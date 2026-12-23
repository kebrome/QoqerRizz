import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { createHttpDb, withTransaction, type TransactionHandle } from "../index.js";
import {
  auditLogs,
  burstMessages,
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBursts,
  deletedAccounts,
  deletedConnections,
  messages,
  outboxEvents,
  owners,
  pendingBusinessMessages,
  pendingConnectionReactivations,
  pendingMessageMutations,
  processedUpdates,
  replyDrafts
} from "../schema.js";
import { stagePendingBriefCandidateTx } from "./brief-repo.js";
import { computeBurstSchedule } from "../../domain/burst-policy.js";
import { classifyBusinessMessageSender } from "../../domain/sender-classifier.js";
import { detectUrgency } from "../../domain/urgency.js";
import type { BusinessBotRights, BusinessConnectionStatus } from "../../domain/types.js";
import type {
  ConnectionStateSnapshot,
  IngestConnectionResult,
  IngestMessageResult,
  IngestMutationResult,
  IngestRepository
} from "../../ports/repositories.js";
import {
  deletedBusinessMessagesSchema,
  telegramMessageSchema,
  type TelegramBusinessConnection,
  type TelegramDeletedBusinessMessages,
  type TelegramMessage
} from "../../telegram/schemas.js";

const STAGING_TTL_MS = 24 * 60 * 60 * 1000;

function toRights(conn: TelegramBusinessConnection): BusinessBotRights {
  return {
    canReply: conn.rights?.can_reply ?? false,
    canReadMessages: conn.rights?.can_read_messages ?? false,
    canDeleteSentMessages: conn.rights?.can_delete_sent_messages ?? false,
    canDeleteAllMessages: conn.rights?.can_delete_all_messages ?? false
  };
}

function statesEqual(a: ConnectionStateSnapshot, b: ConnectionStateSnapshot): boolean {
  return (
    a.status === b.status &&
    a.isEnabled === b.isEnabled &&
    a.canReply === b.canReply
  );
}

async function applyPendingMutationsTx(
  tx: TransactionHandle,
  businessConnectionId: string,
  telegramMessageId: number
): Promise<void> {
  const [msg] = await tx
    .select({
      id: messages.id,
      rawUpdateId: messages.rawUpdateId
    })
    .from(messages)
    .where(
      and(
        eq(messages.businessConnectionId, businessConnectionId),
        eq(messages.telegramMessageId, telegramMessageId)
      )
    )
    .for("update");

  if (!msg) {
    return;
  }

  const unapplied = await tx
    .select()
    .from(pendingMessageMutations)
    .where(
      and(
        eq(pendingMessageMutations.businessConnectionId, businessConnectionId),
        eq(pendingMessageMutations.telegramMessageId, telegramMessageId),
        isNull(pendingMessageMutations.appliedAt)
      )
    )
    .orderBy(asc(pendingMessageMutations.rawUpdateId))
    .for("update");

  let latestUpdateId = msg.rawUpdateId;
  const now = new Date();

  for (const mutation of unapplied) {
    if (mutation.mutationType === "EDIT") {
      if (mutation.rawUpdateId > latestUpdateId) {
        await tx
          .update(messages)
          .set({
            text: mutation.newText,
            isEdited: true,
            rawUpdateId: mutation.rawUpdateId
          })
          .where(eq(messages.id, msg.id));
        latestUpdateId = mutation.rawUpdateId;
      }
    } else if (mutation.mutationType === "DELETE") {
      await tx
        .update(messages)
        .set({ isDeleted: true })
        .where(eq(messages.id, msg.id));
    }

    await tx
      .update(pendingMessageMutations)
      .set({ appliedAt: now })
      .where(eq(pendingMessageMutations.id, mutation.id));
  }
}

export class DrizzleIngestRepository implements IngestRepository {
  constructor(private readonly databaseUrl: string) {}

  async recordConfigUpdateAtomically(
    updateId: number
  ): Promise<{ deduplicated: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const inserted = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      return { deduplicated: inserted.length === 0 };
    });
  }

  async ingestBusinessConnectionAtomically(
    updateId: number,
    connection: TelegramBusinessConnection
  ): Promise<IngestConnectionResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      // Canonical lock order: 1) owner_tg:<telegramUserId>, 2) biz_conn:<connectionId>
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${connection.user.id}`}, 0))`
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${connection.id}`}, 0))`
      );

      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "BUSINESS", telegramUpdateId: updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          stale: false,
          suppressed: false,
          reactivationNotificationId: null,
          outboxEventId: null,
          connectionId: null
        };
      }

      // Check deleted_accounts tombstone before linking or creating any connection
      const [deletedAcc] = await tx
        .select()
        .from(deletedAccounts)
        .where(eq(deletedAccounts.telegramUserId, connection.user.id));

      if (deletedAcc) {
        await tx
          .insert(deletedConnections)
          .values({
            telegramConnectionId: connection.id,
            lastSeenUpdateId: updateId
          })
          .onConflictDoUpdate({
            target: deletedConnections.telegramConnectionId,
            set: {
              lastSeenUpdateId: sql`GREATEST(${deletedConnections.lastSeenUpdateId}, ${updateId})`
            }
          });

        await tx
          .delete(pendingBusinessMessages)
          .where(eq(pendingBusinessMessages.telegramConnectionId, connection.id));

        return {
          deduplicated: false,
          stale: false,
          suppressed: true,
          reactivationNotificationId: null,
          outboxEventId: null,
          connectionId: null
        };
      }

      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.telegramUserId, connection.user.id));

      const rights = toRights(connection);

      // Check deleted_connections tombstone (requires explicit reactivation even after re-registration)
      const [deletedConn] = await tx
        .select()
        .from(deletedConnections)
        .where(eq(deletedConnections.telegramConnectionId, connection.id));

      if (deletedConn) {
        if (updateId <= deletedConn.lastSeenUpdateId) {
          return {
            deduplicated: false,
            stale: true,
            suppressed: true,
            reactivationNotificationId: null,
            outboxEventId: null,
            connectionId: null
          };
        }

        let reactivationNotificationId: string | null = null;
        if (
          owner &&
          owner.status === "ACTIVE" &&
          owner.configChatId &&
          connection.is_enabled
        ) {
          const expiresAt = new Date(Date.now() + STAGING_TTL_MS);
          await tx
            .insert(pendingConnectionReactivations)
            .values({
              telegramConnectionId: connection.id,
              ownerId: owner.id,
              telegramUserId: connection.user.id,
              userChatId: connection.user_chat_id,
              rightsJson: rights,
              lastUpdateId: updateId,
              expiresAt
            })
            .onConflictDoUpdate({
              target: pendingConnectionReactivations.telegramConnectionId,
              set: {
                rightsJson: rights,
                lastUpdateId: updateId,
                expiresAt
              },
              where: sql`${pendingConnectionReactivations.lastUpdateId} < ${updateId}`
            });

          const [notif] = await tx
            .insert(configNotifications)
            .values({
              ownerId: owner.id,
              chatId: owner.configChatId,
              idempotencyKey: `biz:${updateId}:REACTIVATION_PROMPT`,
              kind: "SEND_MESSAGE",
              payloadJson: {
                text: `A previously deleted Telegram Business connection (${connection.id}) was re-enabled in Telegram. Do you want to reactivate it in QoqerRizz?`,
                replyMarkup: {
                  inline_keyboard: [
                    [
                      {
                        text: "Re-activate Connection",
                        callback_data: `conn:reactivate:${connection.id}`
                      },
                      {
                        text: "Keep Disabled",
                        callback_data: `conn:keep_disabled:${connection.id}`
                      }
                    ]
                  ]
                }
              },
              status: "PENDING"
            })
            .onConflictDoNothing()
            .returning({ id: configNotifications.id });
          reactivationNotificationId = notif?.id ?? null;
        }

        return {
          deduplicated: false,
          stale: false,
          suppressed: true,
          reactivationNotificationId,
          outboxEventId: null,
          connectionId: null
        };
      }

      const [existing] = await tx
        .select()
        .from(businessConnections)
        .where(eq(businessConnections.telegramConnectionId, connection.id));

      if (existing && updateId <= existing.lastConnectionUpdateId) {
        return {
          deduplicated: false,
          stale: true,
          suppressed: false,
          reactivationNotificationId: null,
          outboxEventId: null,
          connectionId: existing.id
        };
      }

      const ownerOnboarded =
        owner !== undefined &&
        (owner.status === "ACTIVE" || owner.status === "PAUSED");

      const newStatus: BusinessConnectionStatus = !ownerOnboarded
        ? "PENDING_ONBOARDING"
        : !connection.is_enabled
          ? "DISABLED"
          : !rights.canReply
            ? "INSUFFICIENT_PERMISSIONS"
            : "ACTIVE";

      const newState: ConnectionStateSnapshot = {
        status: newStatus,
        isEnabled: connection.is_enabled,
        canReply: rights.canReply
      };

      const previousState: ConnectionStateSnapshot | null = existing
        ? {
            status: existing.status,
            isEnabled: existing.isEnabled,
            canReply: existing.rightsJson.canReply
          }
        : null;

      const now = new Date();
      let connectionId: string;
      const effectiveOwnerId = owner?.id ?? existing?.ownerId ?? null;

      if (!existing) {
        const [inserted] = await tx
          .insert(businessConnections)
          .values({
            ownerId: effectiveOwnerId,
            telegramUserId: connection.user.id,
            telegramConnectionId: connection.id,
            userChatId: connection.user_chat_id,
            status: newStatus,
            isEnabled: connection.is_enabled,
            rightsJson: rights,
            lastConnectionUpdateId: updateId,
            connectedAt: new Date(connection.date * 1000),
            updatedAt: now
          })
          .returning({ id: businessConnections.id });
        connectionId = inserted!.id;
      } else {
        await tx
          .update(businessConnections)
          .set({
            ownerId: effectiveOwnerId,
            userChatId: connection.user_chat_id,
            status: newStatus,
            isEnabled: connection.is_enabled,
            rightsJson: rights,
            lastConnectionUpdateId: updateId,
            updatedAt: now
          })
          .where(eq(businessConnections.id, existing.id));
        connectionId = existing.id;
      }

      const shouldEmitOutbox =
        previousState === null || !statesEqual(previousState, newState);

      let outboxEventId: string | null = null;
      if (shouldEmitOutbox) {
        const [outbox] = await tx
          .insert(outboxEvents)
          .values({
            ownerId: effectiveOwnerId,
            contactId: null,
            businessConnectionId: connectionId,
            eventType: "CONNECTION_CHANGED",
            payloadJson: {
              telegramConnectionId: connection.id,
              previousState,
              newState,
              updateId
            },
            status: "PENDING"
          })
          .returning({ id: outboxEvents.id });
        outboxEventId = outbox!.id;
      }

      return {
        deduplicated: false,
        stale: false,
        suppressed: false,
        reactivationNotificationId: null,
        outboxEventId,
        connectionId
      };
    });
  }

  async ingestBusinessMessageAtomically(input: {
    updateId: number;
    message: TelegramMessage;
    businessBotId: number;
    insertProcessedUpdate?: boolean;
  }): Promise<IngestMessageResult> {
    const insertProcessed = input.insertProcessedUpdate ?? true;
    const connectionKey = input.message.business_connection_id;
    if (!connectionKey) {
      throw new Error("business_message missing business_connection_id");
    }

    return withTransaction(this.databaseUrl, async (tx) => {
      return this.applyBusinessMessageTx(tx, {
        updateId: input.updateId,
        message: input.message,
        businessBotId: input.businessBotId,
        connectionKey,
        insertProcessedUpdate: insertProcessed
      });
    });
  }

  private async applyBusinessMessageTx(
    tx: TransactionHandle,
    params: {
      updateId: number;
      message: TelegramMessage;
      businessBotId: number;
      connectionKey: string;
      insertProcessedUpdate: boolean;
    }
  ): Promise<IngestMessageResult> {
    const { updateId, message, businessBotId, connectionKey, insertProcessedUpdate } =
      params;

    // 1. Unlocked initial lookup to resolve owner_tg before acquiring locks in canonical order
    const [initialConn] = await tx
      .select({
        telegramUserId: businessConnections.telegramUserId,
        ownerId: businessConnections.ownerId
      })
      .from(businessConnections)
      .where(eq(businessConnections.telegramConnectionId, connectionKey));

    // 2. Canonical lock order: owner_tg:<telegramUserId> -> biz_conn:<telegramConnectionId> (ascending)
    const isLikelyOwnerManual =
      Boolean(initialConn) &&
      message.from?.id === initialConn!.telegramUserId &&
      !message.sender_business_bot;

    if (initialConn) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${initialConn.telegramUserId}`}, 0))`
      );
    }

    let validConnIdsForOwner = new Set<string>();
    if (isLikelyOwnerManual && initialConn!.ownerId) {
      const ownerConns = await tx
        .select({
          id: businessConnections.id,
          telegramConnectionId: businessConnections.telegramConnectionId
        })
        .from(businessConnections)
        .where(eq(businessConnections.ownerId, initialConn!.ownerId))
        .orderBy(asc(businessConnections.telegramConnectionId));

      validConnIdsForOwner = new Set(ownerConns.map((c) => c.id));
      const lockKeys = Array.from(
        new Set([...ownerConns.map((c) => c.telegramConnectionId), connectionKey])
      ).sort((a, b) => a.localeCompare(b));

      for (const tgConnId of lockKeys) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${tgConnId}`}, 0))`
        );
      }
    } else {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${connectionKey}`}, 0))`
      );
    }

    // 3. Revalidate connection & ownership after acquiring advisory locks
    const [connection] = await tx
      .select()
      .from(businessConnections)
      .where(eq(businessConnections.telegramConnectionId, connectionKey));

    if (!connection || connection.ownerId === null) {
      const [deletedConn] = await tx
        .select({ telegramConnectionId: deletedConnections.telegramConnectionId })
        .from(deletedConnections)
        .where(eq(deletedConnections.telegramConnectionId, connectionKey));

      if (deletedConn) {
        return {
          deduplicated: false,
          staged: false,
          suppressed: true,
          eligible: false,
          outboxEventId: null,
          reconciledDraftId: null
        };
      }

      // Stage durably without marking processed_updates so replay applies effects later
      const expiresAt = new Date(Date.now() + STAGING_TTL_MS);
      await tx
        .insert(pendingBusinessMessages)
        .values({
          telegramConnectionId: connectionKey,
          telegramUserId: connection?.telegramUserId ?? message.from?.id ?? 0,
          telegramChatId: message.chat.id,
          telegramMessageId: message.message_id,
          updateType: "MESSAGE",
          rawUpdateId: updateId,
          payloadJson: message as unknown as Record<string, unknown>,
          expiresAt
        })
        .onConflictDoNothing();

      return {
        deduplicated: false,
        staged: true,
        suppressed: false,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    if (insertProcessedUpdate) {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "BUSINESS", telegramUpdateId: updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          staged: false,
          suppressed: false,
          eligible: false,
          outboxEventId: null,
          reconciledDraftId: null
        };
      }
    }

    const [owner] = await tx
      .select()
      .from(owners)
      .where(eq(owners.id, connection.ownerId));

    if (!owner) {
      throw new Error(`Owner ${connection.ownerId} missing for connection ${connection.id}`);
    }

    const classification = classifyBusinessMessageSender({
      ...(message.from ? { from: message.from } : {}),
      ...(message.sender_business_bot
        ? { sender_business_bot: message.sender_business_bot }
        : {}),
      chatId: message.chat.id,
      ownerTelegramUserId: owner.telegramUserId,
      qoqerRizzBusinessBotId: businessBotId
    });

    const displayName = [message.chat.first_name, message.chat.last_name]
      .filter(Boolean)
      .join(" ") || null;

    const [contact] = await tx
      .insert(contacts)
      .values({
        ownerId: owner.id,
        telegramChatId: message.chat.id,
        telegramUserId: classification.role === "CONTACT" ? message.from?.id ?? null : null,
        displayName,
        username: message.chat.username ?? null
      })
      .onConflictDoUpdate({
        target: [contacts.ownerId, contacts.telegramChatId],
        set: {
          displayName,
          username: message.chat.username ?? null,
          updatedAt: new Date()
        }
      })
      .returning();

    // Strict text-only MVP: never substitute message.caption for message.text
    const text =
      typeof message.text === "string" ? message.text : null;
    const hasNonEmptyText =
      typeof message.text === "string" && message.text.trim().length > 0;
    const hasUnsupportedMedia =
      message.photo !== undefined ||
      message.voice !== undefined ||
      message.audio !== undefined ||
      message.video !== undefined ||
      message.video_note !== undefined ||
      message.animation !== undefined ||
      message.sticker !== undefined ||
      message.document !== undefined;
    const isSupportedTextMessage = hasNonEmptyText && !hasUnsupportedMedia;
    const sentAt = new Date(message.date * 1000);

    const [insertedMsg] = await tx
      .insert(messages)
      .values({
        ownerId: owner.id,
        contactId: contact!.id,
        businessConnectionId: connection.id,
        telegramMessageId: message.message_id,
        senderRole: classification.role,
        text,
        replyToTelegramMsgId: message.reply_to_message?.message_id ?? null,
        rawUpdateId: updateId,
        sentAt
      })
      .onConflictDoNothing()
      .returning({ id: messages.id });

    await applyPendingMutationsTx(tx, connection.id, message.message_id);

    // Update 24h conversation eligibility ONLY for confirmed CONTACT messages
    if (classification.role === "CONTACT") {
      await tx
        .insert(connectionConversations)
        .values({
          ownerId: owner.id,
          businessConnectionId: connection.id,
          contactId: contact!.id,
          lastIncomingCustomerMsgAt: sentAt,
          updatedAt: new Date()
        })
        .onConflictDoUpdate({
          target: [
            connectionConversations.ownerId,
            connectionConversations.businessConnectionId,
            connectionConversations.contactId
          ],
          set: {
            lastIncomingCustomerMsgAt: sql`GREATEST(COALESCE(${connectionConversations.lastIncomingCustomerMsgAt}, '-infinity'::timestamptz), ${sentAt})`,
            updatedAt: new Date()
          }
        });
    }

    const messageId =
      insertedMsg?.id ??
      (
        await tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.businessConnectionId, connection.id),
              eq(messages.telegramMessageId, message.message_id)
            )
          )
      )[0]!.id;

    // 1. BOT_AUTO echo reconciliation (strict 7-criteria match)
    if (classification.role === "BOT_AUTO") {
      const reconciledDraftId = await this.tryReconcileEchoTx(tx, {
        ownerId: owner.id,
        contactId: contact!.id,
        businessConnectionId: connection.id,
        telegramMessageId: message.message_id,
        text,
        replyToTelegramMsgId: message.reply_to_message?.message_id ?? null,
        sentAt
      });

      return {
        deduplicated: false,
        staged: false,
        suppressed: false,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId
      };
    }

    // 2. AMBIGUOUS sender -> record conservatively, never pause or schedule burst
    if (classification.role === "AMBIGUOUS") {
      await tx.insert(auditLogs).values({
        ownerId: owner.id,
        actor: "SYSTEM",
        action: "AMBIGUOUS_SENDER_RECORDED",
        metadataJson: {
          messageId,
          reason: classification.reason
        }
      });

      return {
        deduplicated: false,
        staged: false,
        suppressed: false,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    // 3. Connection & owner eligibility check
    const isEligible =
      connection.status === "ACTIVE" &&
      connection.isEnabled &&
      connection.assistantEnabled &&
      connection.rightsJson.canReply &&
      owner.status === "ACTIVE";

    if (!isEligible) {
      await tx.insert(auditLogs).values({
        ownerId: owner.id,
        actor: "SYSTEM",
        action: "MESSAGE_RECORDED_CONNECTION_INELIGIBLE",
        metadataJson: {
          messageId,
          connectionStatus: connection.status,
          isEnabled: connection.isEnabled,
          assistantEnabled: connection.assistantEnabled,
          canReply: connection.rightsJson.canReply,
          ownerStatus: owner.status
        }
      });

      return {
        deduplicated: false,
        staged: false,
        suppressed: false,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    // 4. Eligible OWNER_MANUAL -> stage brief candidate if ARMED, cancel active burst, unleased outbox & stale drafts (without activating persistent Manual Takeover)
    if (classification.role === "OWNER_MANUAL") {
      await tx
        .update(outboxEvents)
        .set({
          status: "CANCELLED",
          lastError: "owner_manual_reply",
          leaseToken: null,
          leaseUntil: null
        })
        .where(
          and(
            eq(outboxEvents.ownerId, owner.id),
            eq(outboxEvents.contactId, contact!.id),
            inArray(outboxEvents.eventType, ["CONTACT_MSG", "SEND_DRAFT"]),
            inArray(outboxEvents.status, ["PENDING", "WAITING_RETRY"]),
            sql`(${outboxEvents.leaseUntil} IS NULL OR ${outboxEvents.leaseUntil} < now())`
          )
        );

      const briefStage = await stagePendingBriefCandidateTx(tx, {
        ownerId: owner.id,
        ownerTelegramUserId: owner.telegramUserId,
        ownerConfigChatId: owner.configChatId,
        businessConnectionId: connection.id,
        contactId: contact!.id,
        recipientDisplayName: displayName,
        recipientUsername: message.chat.username ?? null,
        telegramChatId: message.chat.id,
        chatType: message.chat.type,
        messageId,
        isNewMessage: Boolean(insertedMsg)
      });

      let configNotificationId: string | null = null;
      let stagedBriefId: string | null = null;
      if (briefStage.staged) {
        configNotificationId = briefStage.notificationId;
        stagedBriefId = briefStage.briefId;
        await tx.insert(auditLogs).values({
          ownerId: owner.id,
          actor: "OWNER",
          action: "CONVERSATION_BRIEF_CANDIDATE_STAGED",
          metadataJson: {
            briefId: briefStage.briefId,
            contactId: contact!.id,
            businessConnectionId: connection.id,
            messageId
          }
        });
      } else if (briefStage.reason === "contact_already_has_active_brief") {
        await tx.insert(auditLogs).values({
          ownerId: owner.id,
          actor: "SYSTEM",
          action: "CONVERSATION_BRIEF_CLAIM_SKIPPED_EXISTING_ACTIVE",
          metadataJson: {
            contactId: contact!.id,
            businessConnectionId: connection.id,
            messageId
          }
        });
      }

      const existingBursts = await tx
        .select()
        .from(conversationBursts)
        .where(
          and(
            eq(conversationBursts.ownerId, owner.id),
            eq(conversationBursts.contactId, contact!.id)
          )
        )
        .orderBy(asc(conversationBursts.businessConnectionId))
        .for("update");

      const outboxEventIds: string[] = [];
      let primaryOutboxId: string | null = null;
      let currentConnHandled = false;
      const now = new Date();

      for (const existing of existingBursts) {
        const isCurrentConn = existing.businessConnectionId === connection.id;
        if (isCurrentConn) {
          currentConnHandled = true;
        }

        const [updatedBurst] = await tx
          .update(conversationBursts)
          .set({
            status: "CANCELLED_BY_OWNER",
            generation: sql`${conversationBursts.generation} + 1`,
            isUrgent: false,
            burstStartedAt: null,
            scheduledReplyAt: null,
            maxWaitAt: null,
            processingLeaseUntil: null,
            processingLeaseToken: null,
            attemptCount: 0,
            lastFailureCode: null,
            lastFailureReason: null,
            lastFailureAt: null,
            failedAt: null,
            ...(isCurrentConn ? { lastMessageId: messageId } : {}),
            updatedAt: now
          })
          .where(eq(conversationBursts.id, existing.id))
          .returning({ generation: conversationBursts.generation });

        if (isCurrentConn || validConnIdsForOwner.has(existing.businessConnectionId)) {
          const [outbox] = await tx
            .insert(outboxEvents)
            .values({
              ownerId: owner.id,
              contactId: contact!.id,
              businessConnectionId: existing.businessConnectionId,
              eventType: "OWNER_MANUAL",
              payloadJson: {
                businessConnectionId: existing.businessConnectionId,
                messageId,
                generation: updatedBurst!.generation,
                cancelledAtMs: now.getTime()
              },
              status: "PENDING"
            })
            .returning({ id: outboxEvents.id });

          if (outbox) {
            outboxEventIds.push(outbox.id);
            if (isCurrentConn) {
              primaryOutboxId = outbox.id;
            }
          }
        }
      }

      if (!currentConnHandled) {
        const [burst] = await tx
          .insert(conversationBursts)
          .values({
            ownerId: owner.id,
            businessConnectionId: connection.id,
            contactId: contact!.id,
            status: "CANCELLED_BY_OWNER",
            generation: 1,
            isUrgent: false,
            burstStartedAt: null,
            scheduledReplyAt: null,
            maxWaitAt: null,
            processingLeaseUntil: null,
            processingLeaseToken: null,
            lastMessageId: messageId,
            updatedAt: now
          })
          .returning({ generation: conversationBursts.generation });

        const [outbox] = await tx
          .insert(outboxEvents)
          .values({
            ownerId: owner.id,
            contactId: contact!.id,
            businessConnectionId: connection.id,
            eventType: "OWNER_MANUAL",
            payloadJson: {
              businessConnectionId: connection.id,
              messageId,
              generation: burst!.generation,
              cancelledAtMs: now.getTime()
            },
            status: "PENDING"
          })
          .returning({ id: outboxEvents.id });

        if (outbox) {
          outboxEventIds.push(outbox.id);
          primaryOutboxId = outbox.id;
        }
      }

      // Never touch DELIVERY_UNKNOWN drafts
      await tx
        .update(replyDrafts)
        .set({
          status: "CANCELLED_STALE",
          staleReason: "owner_manual_reply",
          updatedAt: now
        })
        .where(
          and(
            eq(replyDrafts.ownerId, owner.id),
            eq(replyDrafts.contactId, contact!.id),
            inArray(replyDrafts.status, ["PENDING_APPROVAL", "READY_TO_SEND"])
          )
        );

      return {
        deduplicated: false,
        staged: false,
        suppressed: false,
        eligible: true,
        outboxEventId: primaryOutboxId ?? outboxEventIds[0] ?? null,
        outboxEventIds,
        reconciledDraftId: null,
        configNotificationId,
        stagedBriefId
      };
    }

    // 5. Strict text-only MVP guard: ignore non-text/media/empty messages without scheduling AI burst
    if (!isSupportedTextMessage) {
      await tx.insert(auditLogs).values({
        ownerId: owner.id,
        actor: "SYSTEM",
        action: "UNSUPPORTED_NON_TEXT_MESSAGE_IGNORED",
        metadataJson: {
          messageId,
          hasText: Boolean(message.text),
          hasCaption: Boolean(message.caption),
          hasUnsupportedMedia
        }
      });

      return {
        deduplicated: false,
        staged: false,
        suppressed: false,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    // 6. Suppress burst/outbox creation while contact is in Manual Takeover (message & 24h window already recorded)
    if (
      Boolean(contact!.isPaused) ||
      (contact!.pausedUntil instanceof Date &&
        contact!.pausedUntil.getTime() > Date.now())
    ) {
      await tx.insert(auditLogs).values({
        ownerId: owner.id,
        actor: "SYSTEM",
        action: "CONTACT_MESSAGE_SUPPRESSED_MANUAL_TAKEOVER",
        metadataJson: {
          contactId: contact!.id,
          businessConnectionId: connection.id,
          messageId
        }
      });

      return {
        deduplicated: false,
        staged: false,
        suppressed: true,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    // 7. Eligible CONTACT text message -> schedule/extend burst & emit CONTACT_MSG outbox event
    const urgency = detectUrgency(text, owner.urgentKeywords);
    const nowMs = Date.now();

    const [existingBurst] = await tx
      .select()
      .from(conversationBursts)
      .where(
        and(
          eq(conversationBursts.ownerId, owner.id),
          eq(conversationBursts.businessConnectionId, connection.id),
          eq(conversationBursts.contactId, contact!.id)
        )
      )
      .for("update");

    const isActivePending = existingBurst?.status === "PENDING_BURST";
    const schedule = computeBurstSchedule({
      nowMs,
      existingBurstStartedAtMs: isActivePending
        ? existingBurst.burstStartedAt?.getTime() ?? null
        : null,
      existingScheduledReplyAtMs: isActivePending
        ? existingBurst.scheduledReplyAt?.getTime() ?? null
        : null,
      existingBurstIsUrgent: isActivePending ? existingBurst.isUrgent : false,
      isUrgent: urgency.isUrgent,
      config: {
        burstWindowSec: owner.burstWindowSec,
        maxWaitSec: owner.maxWaitSec
      }
    });

    const [burst] = await tx
      .insert(conversationBursts)
      .values({
        ownerId: owner.id,
        businessConnectionId: connection.id,
        contactId: contact!.id,
        status: "PENDING_BURST",
        generation: 1,
        isUrgent: schedule.effectiveIsUrgent,
        burstStartedAt: new Date(schedule.burstStartedAtMs),
        scheduledReplyAt: new Date(schedule.scheduledReplyAtMs),
        maxWaitAt: new Date(schedule.maxWaitAtMs),
        processingLeaseUntil: null,
        processingLeaseToken: null,
        lastMessageId: messageId,
        updatedAt: new Date()
      })
      .onConflictDoUpdate({
        target: [
          conversationBursts.ownerId,
          conversationBursts.businessConnectionId,
          conversationBursts.contactId
        ],
        set: {
          status: "PENDING_BURST",
          generation: sql`${conversationBursts.generation} + 1`,
          isUrgent: schedule.effectiveIsUrgent,
          burstStartedAt: new Date(schedule.burstStartedAtMs),
          scheduledReplyAt: new Date(schedule.scheduledReplyAtMs),
          maxWaitAt: new Date(schedule.maxWaitAtMs),
          processingLeaseUntil: null,
          processingLeaseToken: null,
          attemptCount: 0,
          lastFailureCode: null,
          lastFailureReason: null,
          lastFailureAt: null,
          failedAt: null,
          lastMessageId: messageId,
          updatedAt: new Date()
        }
      })
      .returning({
        id: conversationBursts.id,
        generation: conversationBursts.generation
      });

    if (isActivePending && existingBurst) {
      // Carry forward messages belonging to this same active burst window to the new generation
      await tx.execute(
        sql`INSERT INTO burst_messages (burst_id, generation, message_id, owner_id, business_connection_id)
            SELECT burst_id, ${burst!.generation}, message_id, owner_id, business_connection_id
            FROM burst_messages
            WHERE burst_id = ${burst!.id} AND generation = ${existingBurst.generation}
            ON CONFLICT DO NOTHING`
      );
    }

    await tx
      .insert(burstMessages)
      .values({
        burstId: burst!.id,
        generation: burst!.generation,
        messageId,
        ownerId: owner.id,
        businessConnectionId: connection.id
      })
      .onConflictDoNothing();

    const [outbox] = await tx
      .insert(outboxEvents)
      .values({
        ownerId: owner.id,
        contactId: contact!.id,
        businessConnectionId: connection.id,
        eventType: "CONTACT_MSG",
        payloadJson: {
          businessConnectionId: connection.id,
          messageId,
          generation: burst!.generation,
          receivedAtMs: nowMs,
          burstStartedAtMs: schedule.burstStartedAtMs,
          scheduledReplyAtMs: schedule.scheduledReplyAtMs,
          maxWaitAtMs: schedule.maxWaitAtMs,
          isUrgent: schedule.effectiveIsUrgent
        },
        status: "PENDING"
      })
      .returning({ id: outboxEvents.id });

    return {
      deduplicated: false,
      staged: false,
      suppressed: false,
      eligible: true,
      outboxEventId: outbox!.id,
      reconciledDraftId: null,
      readReceipt: connection.rightsJson.canReadMessages
        ? {
            businessConnectionId: connectionKey,
            chatId: message.chat.id,
            messageId: message.message_id
          }
        : null
    };
  }

  private async tryReconcileEchoTx(
    tx: TransactionHandle,
    params: {
      ownerId: string;
      contactId: string;
      businessConnectionId: string;
      telegramMessageId: number;
      text: string | null;
      replyToTelegramMsgId: number | null;
      sentAt: Date;
    }
  ): Promise<string | null> {
    if (!params.text) {
      return null;
    }

    const candidates = await tx
      .select()
      .from(replyDrafts)
      .where(
        and(
          eq(replyDrafts.ownerId, params.ownerId),
          eq(replyDrafts.contactId, params.contactId),
          eq(replyDrafts.businessConnectionId, params.businessConnectionId),
          inArray(replyDrafts.status, ["SENDING", "DELIVERY_UNKNOWN"]),
          eq(replyDrafts.draftText, params.text)
        )
      )
      .for("update");

    const sentMs = params.sentAt.getTime();
    const strictMatches = candidates.filter((draft) => {
      const replyMatches =
        (draft.replyToTelegramMsgId ?? null) === params.replyToTelegramMsgId;
      if (!replyMatches || !draft.deliveryStartedAt) {
        return false;
      }
      const startedMs = draft.deliveryStartedAt.getTime();
      return sentMs >= startedMs - 5_000 && sentMs <= startedMs + 120_000;
    });

    if (strictMatches.length === 1) {
      const match = strictMatches[0]!;
      await tx
        .update(replyDrafts)
        .set({
          status: "SENT",
          sentTelegramMessageId: params.telegramMessageId,
          updatedAt: new Date()
        })
        .where(eq(replyDrafts.id, match.id));
      return match.id;
    }

    if (strictMatches.length > 1) {
      await tx.insert(auditLogs).values({
        ownerId: params.ownerId,
        actor: "SYSTEM",
        action: "AMBIGUOUS_ECHO_RECONCILIATION",
        metadataJson: {
          telegramMessageId: params.telegramMessageId,
          candidateDraftIds: strictMatches.map((d) => d.id)
        }
      });
    }

    return null;
  }

  async ingestEditedBusinessMessageAtomically(input: {
    updateId: number;
    message: TelegramMessage;
    insertProcessedUpdate?: boolean;
  }): Promise<IngestMutationResult> {
    const connectionKey = input.message.business_connection_id;
    if (!connectionKey) {
      throw new Error("edited_business_message missing business_connection_id");
    }

    return withTransaction(this.databaseUrl, async (tx) => {
      return this.applyEditedMessageTx(tx, {
        updateId: input.updateId,
        message: input.message,
        connectionKey,
        insertProcessedUpdate: input.insertProcessedUpdate ?? true
      });
    });
  }

  private async applyEditedMessageTx(
    tx: TransactionHandle,
    params: {
      updateId: number;
      message: TelegramMessage;
      connectionKey: string;
      insertProcessedUpdate: boolean;
    }
  ): Promise<IngestMutationResult> {
    const [connection] = await tx
      .select()
      .from(businessConnections)
      .where(eq(businessConnections.telegramConnectionId, params.connectionKey));

    if (!connection || connection.ownerId === null) {
      const [deletedConn] = await tx
        .select({ telegramConnectionId: deletedConnections.telegramConnectionId })
        .from(deletedConnections)
        .where(eq(deletedConnections.telegramConnectionId, params.connectionKey));

      if (deletedConn) {
        return {
          deduplicated: false,
          staged: false,
          suppressed: true,
          updatedCount: 0,
          queuedMutationCount: 0
        };
      }

      await tx
        .insert(pendingBusinessMessages)
        .values({
          telegramConnectionId: params.connectionKey,
          telegramUserId: connection?.telegramUserId ?? params.message.from?.id ?? 0,
          telegramChatId: params.message.chat.id,
          telegramMessageId: params.message.message_id,
          updateType: "EDIT",
          rawUpdateId: params.updateId,
          payloadJson: params.message as unknown as Record<string, unknown>,
          expiresAt: new Date(Date.now() + STAGING_TTL_MS)
        })
        .onConflictDoNothing();

      return {
        deduplicated: false,
        staged: true,
        suppressed: false,
        updatedCount: 0,
        queuedMutationCount: 0
      };
    }

    if (params.insertProcessedUpdate) {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "BUSINESS", telegramUpdateId: params.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          staged: false,
          suppressed: false,
          updatedCount: 0,
          queuedMutationCount: 0
        };
      }
    }

    const [existingMsg] = await tx
      .select({ id: messages.id, rawUpdateId: messages.rawUpdateId })
      .from(messages)
      .where(
        and(
          eq(messages.businessConnectionId, connection.id),
          eq(messages.telegramMessageId, params.message.message_id)
        )
      )
      .for("update");

    if (existingMsg) {
      if (params.updateId > existingMsg.rawUpdateId) {
        await tx
          .update(messages)
          .set({
            text: params.message.text ?? params.message.caption ?? null,
            isEdited: true,
            rawUpdateId: params.updateId
          })
          .where(eq(messages.id, existingMsg.id));
        return {
          deduplicated: false,
          staged: false,
          suppressed: false,
          updatedCount: 1,
          queuedMutationCount: 0
        };
      }
      return {
        deduplicated: false,
        staged: false,
        suppressed: false,
        updatedCount: 0,
        queuedMutationCount: 0
      };
    }

    await tx
      .insert(pendingMessageMutations)
      .values({
        businessConnectionId: connection.id,
        telegramMessageId: params.message.message_id,
        mutationType: "EDIT",
        newText: params.message.text ?? params.message.caption ?? null,
        rawUpdateId: params.updateId,
        expiresAt: new Date(Date.now() + STAGING_TTL_MS)
      })
      .onConflictDoNothing();

    return {
      deduplicated: false,
      staged: false,
      suppressed: false,
      updatedCount: 0,
      queuedMutationCount: 1
    };
  }

  async ingestDeletedBusinessMessagesAtomically(input: {
    updateId: number;
    deleted: TelegramDeletedBusinessMessages;
    insertProcessedUpdate?: boolean;
  }): Promise<IngestMutationResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      return this.applyDeletedMessagesTx(tx, {
        updateId: input.updateId,
        deleted: input.deleted,
        insertProcessedUpdate: input.insertProcessedUpdate ?? true
      });
    });
  }

  private async applyDeletedMessagesTx(
    tx: TransactionHandle,
    params: {
      updateId: number;
      deleted: TelegramDeletedBusinessMessages;
      insertProcessedUpdate: boolean;
    }
  ): Promise<IngestMutationResult> {
    const [connection] = await tx
      .select()
      .from(businessConnections)
      .where(
        eq(
          businessConnections.telegramConnectionId,
          params.deleted.business_connection_id
        )
      );

    if (!connection || connection.ownerId === null) {
      const [deletedConn] = await tx
        .select({ telegramConnectionId: deletedConnections.telegramConnectionId })
        .from(deletedConnections)
        .where(
          eq(
            deletedConnections.telegramConnectionId,
            params.deleted.business_connection_id
          )
        );

      if (deletedConn) {
        return {
          deduplicated: false,
          staged: false,
          suppressed: true,
          updatedCount: 0,
          queuedMutationCount: 0
        };
      }

      await tx
        .insert(pendingBusinessMessages)
        .values({
          telegramConnectionId: params.deleted.business_connection_id,
          telegramUserId: connection?.telegramUserId ?? 0,
          telegramChatId: params.deleted.chat.id,
          telegramMessageId: params.deleted.message_ids[0] ?? null,
          updateType: "DELETE",
          rawUpdateId: params.updateId,
          payloadJson: params.deleted as unknown as Record<string, unknown>,
          expiresAt: new Date(Date.now() + STAGING_TTL_MS)
        })
        .onConflictDoNothing();

      return {
        deduplicated: false,
        staged: true,
        suppressed: false,
        updatedCount: 0,
        queuedMutationCount: 0
      };
    }

    if (params.insertProcessedUpdate) {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "BUSINESS", telegramUpdateId: params.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          staged: false,
          suppressed: false,
          updatedCount: 0,
          queuedMutationCount: 0
        };
      }
    }

    const updated = await tx
      .update(messages)
      .set({ isDeleted: true })
      .where(
        and(
          eq(messages.businessConnectionId, connection.id),
          inArray(messages.telegramMessageId, params.deleted.message_ids)
        )
      )
      .returning({ telegramMessageId: messages.telegramMessageId });

    const updatedSet = new Set(updated.map((r) => r.telegramMessageId));
    const missingIds = params.deleted.message_ids.filter(
      (id) => !updatedSet.has(id)
    );

    if (missingIds.length > 0) {
      await tx
        .insert(pendingMessageMutations)
        .values(
          missingIds.map((msgId) => ({
            businessConnectionId: connection.id,
            telegramMessageId: msgId,
            mutationType: "DELETE" as const,
            newText: null,
            rawUpdateId: params.updateId,
            expiresAt: new Date(Date.now() + STAGING_TTL_MS)
          }))
        )
        .onConflictDoNothing();
    }

    return {
      deduplicated: false,
      staged: false,
      suppressed: false,
      updatedCount: updated.length,
      queuedMutationCount: missingIds.length
    };
  }

  async replayPendingBatchForConnection(input: {
    connectionId: string;
    telegramConnectionId: string;
    leaseToken: string;
    businessBotId: number;
    limit: number;
  }): Promise<{ replayedCount: number; lostLease: boolean }> {
    const httpDb = createHttpDb(this.databaseUrl);
    const pendingRows = await httpDb
      .select()
      .from(pendingBusinessMessages)
      .where(
        and(
          eq(
            pendingBusinessMessages.telegramConnectionId,
            input.telegramConnectionId
          ),
          isNull(pendingBusinessMessages.replayedAt)
        )
      )
      .orderBy(asc(pendingBusinessMessages.rawUpdateId))
      .limit(input.limit);

    let replayedCount = 0;

    for (const row of pendingRows) {
      const outcome = await withTransaction(this.databaseUrl, async (tx) => {
        const leaseExtension = new Date(Date.now() + 60_000);
        const claimed = await tx
          .update(businessConnections)
          .set({ replayLeaseUntil: leaseExtension })
          .where(
            and(
              eq(businessConnections.id, input.connectionId),
              sql`${businessConnections.ownerId} IS NOT NULL`,
              eq(businessConnections.replayLeaseToken, input.leaseToken),
              sql`${businessConnections.replayLeaseUntil} > now()`
            )
          )
          .returning({ id: businessConnections.id });

        if (claimed.length === 0) {
          return { lostLease: true };
        }

        const deduped = await tx
          .insert(processedUpdates)
          .values({ botType: "BUSINESS", telegramUpdateId: row.rawUpdateId })
          .onConflictDoNothing()
          .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

        if (deduped.length > 0) {
          if (row.updateType === "MESSAGE") {
            const parsed = telegramMessageSchema.parse(row.payloadJson);
            await this.applyBusinessMessageTx(tx, {
              updateId: row.rawUpdateId,
              message: parsed,
              businessBotId: input.businessBotId,
              connectionKey: input.telegramConnectionId,
              insertProcessedUpdate: false
            });
          } else if (row.updateType === "EDIT") {
            const parsed = telegramMessageSchema.parse(row.payloadJson);
            await this.applyEditedMessageTx(tx, {
              updateId: row.rawUpdateId,
              message: parsed,
              connectionKey: input.telegramConnectionId,
              insertProcessedUpdate: false
            });
          } else if (row.updateType === "DELETE") {
            const parsed = deletedBusinessMessagesSchema.parse(row.payloadJson);
            await this.applyDeletedMessagesTx(tx, {
              updateId: row.rawUpdateId,
              deleted: parsed,
              insertProcessedUpdate: false
            });
          }
        }

        await tx
          .update(pendingBusinessMessages)
          .set({ replayedAt: new Date() })
          .where(eq(pendingBusinessMessages.id, row.id));

        return { lostLease: false };
      });

      if (outcome.lostLease) {
        return { replayedCount, lostLease: true };
      }

      replayedCount += 1;
    }

    return { replayedCount, lostLease: false };
  }

  async findUnreplayedConnectionIds(limit: number): Promise<string[]> {
    const httpDb = createHttpDb(this.databaseUrl);
    const rows = await httpDb
      .selectDistinct({
        telegramConnectionId: businessConnections.telegramConnectionId
      })
      .from(pendingBusinessMessages)
      .innerJoin(
        businessConnections,
        eq(
          businessConnections.telegramConnectionId,
          pendingBusinessMessages.telegramConnectionId
        )
      )
      .where(
        and(
          isNull(pendingBusinessMessages.replayedAt),
          isNotNull(businessConnections.ownerId),
          sql`(${businessConnections.replayLeaseUntil} IS NULL OR ${businessConnections.replayLeaseUntil} < now())`
        )
      )
      .limit(limit);

    return rows.map((r) => r.telegramConnectionId);
  }

  async purgeExpiredStagingRows(now = new Date()): Promise<{
    deletedPendingMessages: number;
    deletedPendingMutations: number;
    deletedPendingReactivations: number;
  }> {
    const httpDb = createHttpDb(this.databaseUrl);
    const deletedMsgs = await httpDb
      .delete(pendingBusinessMessages)
      .where(lt(pendingBusinessMessages.expiresAt, now))
      .returning({ id: pendingBusinessMessages.id });

    const deletedMuts = await httpDb
      .delete(pendingMessageMutations)
      .where(lt(pendingMessageMutations.expiresAt, now))
      .returning({ id: pendingMessageMutations.id });

    const deletedReactivations = await httpDb
      .delete(pendingConnectionReactivations)
      .where(lt(pendingConnectionReactivations.expiresAt, now))
      .returning({ id: pendingConnectionReactivations.id });

    return {
      deletedPendingMessages: deletedMsgs.length,
      deletedPendingMutations: deletedMuts.length,
      deletedPendingReactivations: deletedReactivations.length
    };
  }
}

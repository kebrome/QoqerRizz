import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { createHttpDb, withTransaction, type TransactionHandle } from "../index.js";
import {
  auditLogs,
  businessConnections,
  contacts,
  conversationBursts,
  messages,
  outboxEvents,
  owners,
  pendingBusinessMessages,
  pendingMessageMutations,
  processedUpdates,
  replyDrafts
} from "../schema.js";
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

const STAGING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
          outboxEventId: null,
          connectionId: existing.id
        };
      }

      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.telegramUserId, connection.user.id));

      const rights = toRights(connection);
      const newStatus: BusinessConnectionStatus =
        !owner || owner.status !== "ACTIVE"
          ? "PENDING_ONBOARDING"
          : connection.is_enabled
            ? "ACTIVE"
            : "DISABLED";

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
            disconnectedAt: connection.is_enabled ? null : now,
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
            disconnectedAt: connection.is_enabled ? null : now,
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

    const [connection] = await tx
      .select()
      .from(businessConnections)
      .where(eq(businessConnections.telegramConnectionId, connectionKey));

    if (!connection || connection.ownerId === null) {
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

    const text = message.text ?? message.caption ?? null;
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
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    // 3. Connection & owner eligibility check
    const isEligible =
      connection.status === "ACTIVE" &&
      connection.isEnabled &&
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
          canReply: connection.rightsJson.canReply,
          ownerStatus: owner.status
        }
      });

      return {
        deduplicated: false,
        staged: false,
        eligible: false,
        outboxEventId: null,
        reconciledDraftId: null
      };
    }

    // 4. Eligible OWNER_MANUAL -> cancel active burst, pause contact, cancel non-uncertain drafts
    if (classification.role === "OWNER_MANUAL") {
      const pausedUntil = new Date(
        Date.now() + owner.autoPauseOnOwnerReplyMin * 60 * 1000
      );

      await tx
        .update(contacts)
        .set({ pausedUntil, updatedAt: new Date() })
        .where(eq(contacts.id, contact!.id));

      const [burst] = await tx
        .insert(conversationBursts)
        .values({
          ownerId: owner.id,
          contactId: contact!.id,
          status: "CANCELLED_BY_OWNER",
          generation: 1,
          lastMessageId: messageId,
          updatedAt: new Date()
        })
        .onConflictDoUpdate({
          target: [conversationBursts.ownerId, conversationBursts.contactId],
          set: {
            status: "CANCELLED_BY_OWNER",
            generation: sql`${conversationBursts.generation} + 1`,
            lastMessageId: messageId,
            updatedAt: new Date()
          }
        })
        .returning({ generation: conversationBursts.generation });

      // Never touch DELIVERY_UNKNOWN drafts
      await tx
        .update(replyDrafts)
        .set({
          status: "CANCELLED_STALE",
          staleReason: "owner_manual_reply",
          updatedAt: new Date()
        })
        .where(
          and(
            eq(replyDrafts.ownerId, owner.id),
            eq(replyDrafts.contactId, contact!.id),
            inArray(replyDrafts.status, ["PENDING_APPROVAL", "READY_TO_SEND"])
          )
        );

      const [outbox] = await tx
        .insert(outboxEvents)
        .values({
          ownerId: owner.id,
          contactId: contact!.id,
          businessConnectionId: connection.id,
          eventType: "OWNER_MANUAL",
          payloadJson: {
            messageId,
            generation: burst!.generation,
            cancelledAtMs: Date.now()
          },
          status: "PENDING"
        })
        .returning({ id: outboxEvents.id });

      return {
        deduplicated: false,
        staged: false,
        eligible: true,
        outboxEventId: outbox!.id,
        reconciledDraftId: null
      };
    }

    // 5. Eligible CONTACT -> schedule/extend burst & emit CONTACT_MSG outbox event
    const urgency = detectUrgency(text, owner.urgentKeywords);
    const nowMs = Date.now();

    const [existingBurst] = await tx
      .select()
      .from(conversationBursts)
      .where(
        and(
          eq(conversationBursts.ownerId, owner.id),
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
        contactId: contact!.id,
        status: "PENDING_BURST",
        generation: 1,
        burstStartedAt: new Date(schedule.burstStartedAtMs),
        scheduledReplyAt: new Date(schedule.scheduledReplyAtMs),
        maxWaitAt: new Date(schedule.maxWaitAtMs),
        lastMessageId: messageId,
        updatedAt: new Date()
      })
      .onConflictDoUpdate({
        target: [conversationBursts.ownerId, conversationBursts.contactId],
        set: {
          status: "PENDING_BURST",
          generation: sql`${conversationBursts.generation} + 1`,
          burstStartedAt: new Date(schedule.burstStartedAtMs),
          scheduledReplyAt: new Date(schedule.scheduledReplyAtMs),
          maxWaitAt: new Date(schedule.maxWaitAtMs),
          lastMessageId: messageId,
          updatedAt: new Date()
        }
      })
      .returning({ generation: conversationBursts.generation });

    const [outbox] = await tx
      .insert(outboxEvents)
      .values({
        ownerId: owner.id,
        contactId: contact!.id,
        businessConnectionId: connection.id,
        eventType: "CONTACT_MSG",
        payloadJson: {
          messageId,
          generation: burst!.generation,
          receivedAtMs: nowMs,
          isUrgent: urgency.isUrgent
        },
        status: "PENDING"
      })
      .returning({ id: outboxEvents.id });

    return {
      deduplicated: false,
      staged: false,
      eligible: true,
      outboxEventId: outbox!.id,
      reconciledDraftId: null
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
          updatedCount: 1,
          queuedMutationCount: 0
        };
      }
      return {
        deduplicated: false,
        staged: false,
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

  async purgeExpiredStagingRows(now = new Date()): Promise<{
    deletedPendingMessages: number;
    deletedPendingMutations: number;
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

    return {
      deletedPendingMessages: deletedMsgs.length,
      deletedPendingMutations: deletedMuts.length
    };
  }
}

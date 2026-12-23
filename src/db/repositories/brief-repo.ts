import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { escapeHtml } from "../../telegram/html.js";
import { createHttpDb, withTransaction, type TransactionHandle } from "../index.js";
import {
  auditLogs,
  burstMessages,
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBriefs,
  conversationBursts,
  messages,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../schema.js";
import { computeBurstSchedule } from "../../domain/burst-policy.js";
import type {
  ConfirmBriefResult,
  ConversationBriefRecord,
  ConversationBriefRepository,
  DeclineBriefResult
} from "../../ports/repositories.js";

const DEFAULT_BRIEF_TTL_HOURS = 24;
const CONFIRMATION_TTL_MS = 15 * 60 * 1000;

export function formatRecipientLabel(input: {
  displayName?: string | null;
  username?: string | null;
}): string {
  const name = input.displayName?.trim();
  const handle = input.username?.trim();
  if (name && handle) {
    return `${name} (@${handle})`;
  }
  if (name) {
    return name;
  }
  if (handle) {
    return `@${handle}`;
  }
  return "this contact";
}

function toBriefRecord(
  row: typeof conversationBriefs.$inferSelect
): ConversationBriefRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    businessConnectionId: row.businessConnectionId,
    contactId: row.contactId,
    goal: row.goal,
    desiredStyle: row.desiredStyle,
    backgroundContext: row.backgroundContext,
    boundaries: row.boundaries,
    status: row.status,
    claimedByMessageId: row.claimedByMessageId,
    claimedAt: row.claimedAt,
    confirmationExpiresAt: row.confirmationExpiresAt,
    expiresAt: row.expiresAt,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

export async function stagePendingBriefCandidateTx(
  tx: TransactionHandle,
  input: {
    ownerId: string;
    ownerTelegramUserId: number;
    ownerConfigChatId: number | null;
    businessConnectionId: string;
    contactId: string;
    recipientDisplayName: string | null;
    recipientUsername: string | null;
    telegramChatId: number;
    chatType: string;
    messageId: string;
    isNewMessage: boolean;
  }
): Promise<
  | { staged: true; briefId: string; notificationId: string | null }
  | {
      staged: false;
      reason:
        | "not_private_chat"
        | "self_chat"
        | "duplicate_message"
        | "no_armed_brief"
        | "armed_brief_expired"
        | "already_pending_confirmation"
        | "contact_already_has_active_brief";
    }
> {
  if (input.chatType !== "private") {
    return { staged: false, reason: "not_private_chat" };
  }
  if (input.telegramChatId === input.ownerTelegramUserId) {
    return { staged: false, reason: "self_chat" };
  }
  if (!input.isNewMessage) {
    return { staged: false, reason: "duplicate_message" };
  }

  const now = new Date();

  const [inFlight] = await tx
    .select()
    .from(conversationBriefs)
    .where(
      and(
        eq(conversationBriefs.ownerId, input.ownerId),
        inArray(conversationBriefs.status, ["ARMED", "PENDING_CONFIRMATION"])
      )
    )
    .for("update");

  if (!inFlight) {
    return { staged: false, reason: "no_armed_brief" };
  }

  if (inFlight.expiresAt.getTime() <= now.getTime()) {
    await tx
      .update(conversationBriefs)
      .set({
        status: "EXPIRED",
        confirmationExpiresAt: null,
        updatedAt: now
      })
      .where(eq(conversationBriefs.id, inFlight.id));
    return { staged: false, reason: "armed_brief_expired" };
  }

  if (inFlight.status === "PENDING_CONFIRMATION") {
    if (
      inFlight.confirmationExpiresAt &&
      inFlight.confirmationExpiresAt.getTime() > now.getTime()
    ) {
      // Never replace an active pending candidate or emit duplicate prompts
      return { staged: false, reason: "already_pending_confirmation" };
    }
    // Confirmation window expired while overall brief lifetime is still valid -> revert to ARMED before staging this new candidate
    await tx
      .update(conversationBriefs)
      .set({
        status: "ARMED",
        businessConnectionId: null,
        contactId: null,
        claimedByMessageId: null,
        confirmationExpiresAt: null,
        updatedAt: now
      })
      .where(eq(conversationBriefs.id, inFlight.id));
  }

  const [existingActive] = await tx
    .select({ id: conversationBriefs.id })
    .from(conversationBriefs)
    .where(
      and(
        eq(conversationBriefs.ownerId, input.ownerId),
        eq(conversationBriefs.businessConnectionId, input.businessConnectionId),
        eq(conversationBriefs.contactId, input.contactId),
        eq(conversationBriefs.status, "ACTIVE")
      )
    )
    .for("update");

  if (existingActive) {
    return { staged: false, reason: "contact_already_has_active_brief" };
  }

  const confirmationExpiresAt = new Date(now.getTime() + CONFIRMATION_TTL_MS);
  const [stagedRow] = await tx
    .update(conversationBriefs)
    .set({
      status: "PENDING_CONFIRMATION",
      businessConnectionId: input.businessConnectionId,
      contactId: input.contactId,
      claimedByMessageId: input.messageId,
      confirmationExpiresAt,
      updatedAt: now
    })
    .where(
      and(
        eq(conversationBriefs.id, inFlight.id),
        eq(conversationBriefs.status, "ARMED")
      )
    )
    .returning({ id: conversationBriefs.id });

  if (!stagedRow) {
    return { staged: false, reason: "no_armed_brief" };
  }

  let notificationId: string | null = null;
  if (input.ownerConfigChatId !== null) {
    const recipientLabel = formatRecipientLabel({
      displayName: input.recipientDisplayName,
      username: input.recipientUsername
    });

    const [notif] = await tx
      .insert(configNotifications)
      .values({
        ownerId: input.ownerId,
        chatId: input.ownerConfigChatId,
        idempotencyKey: `brief_confirm:${stagedRow.id}:${input.messageId}`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text: `🎯 <b>Activate Brief?</b>\n\nYou just messaged <b>${escapeHtml(recipientLabel)}</b>. Should I use your prepared brief for this conversation?`,
          replyMarkup: {
            inline_keyboard: [
              [
                {
                  text: "✓ Yes, Use Brief",
                  callback_data: `brief:confirm:${stagedRow.id}`
                }
              ],
              [
                {
                  text: "Keep Waiting",
                  callback_data: `brief:decline:${stagedRow.id}`
                },
                {
                  text: "Cancel Brief",
                  callback_data: `brief:disarm:${stagedRow.id}`
                }
              ]
            ]
          }
        },
        status: "PENDING"
      })
      .onConflictDoNothing()
      .returning({ id: configNotifications.id });

    notificationId = notif?.id ?? null;
  }

  return { staged: true, briefId: stagedRow.id, notificationId };
}

export class DrizzleConversationBriefRepository
  implements ConversationBriefRepository
{
  constructor(private readonly databaseUrl: string) {}

  async armBriefAtomically(input: {
    ownerId: string;
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
    ttlHours?: number;
  }): Promise<ConversationBriefRecord> {
    const goal = input.goal.trim();
    if (!goal) {
      throw new Error("Brief goal cannot be empty");
    }

    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({ id: owners.id, telegramUserId: owners.telegramUserId })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        throw new Error(`Owner ${input.ownerId} not found`);
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      const now = new Date();
      const ttlHours = input.ttlHours ?? DEFAULT_BRIEF_TTL_HOURS;
      const expiresAt = new Date(now.getTime() + ttlHours * 60 * 60 * 1000);

      await tx
        .update(conversationBriefs)
        .set({
          status: "EXPIRED",
          confirmationExpiresAt: null,
          updatedAt: now
        })
        .where(
          and(
            eq(conversationBriefs.ownerId, input.ownerId),
            inArray(conversationBriefs.status, ["ARMED", "PENDING_CONFIRMATION"]),
            lte(conversationBriefs.expiresAt, now)
          )
        );

      await tx
        .update(conversationBriefs)
        .set({
          status: "CANCELLED",
          businessConnectionId: null,
          contactId: null,
          claimedByMessageId: null,
          confirmationExpiresAt: null,
          cancelledAt: now,
          updatedAt: now
        })
        .where(
          and(
            eq(conversationBriefs.ownerId, input.ownerId),
            inArray(conversationBriefs.status, ["ARMED", "PENDING_CONFIRMATION"])
          )
        );

      const [inserted] = await tx
        .insert(conversationBriefs)
        .values({
          ownerId: input.ownerId,
          goal,
          desiredStyle: input.desiredStyle.trim() || "natural, warm, confident",
          backgroundContext: input.backgroundContext.trim() || "None specified",
          boundaries: input.boundaries.trim() || "Respectful, never pushy",
          status: "ARMED",
          expiresAt,
          updatedAt: now
        })
        .returning();

      return toBriefRecord(inserted!);
    });
  }

  async cancelArmedBriefAtomically(input: {
    ownerId: string;
    briefId?: string;
  }): Promise<{ cancelled: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({ id: owners.id, telegramUserId: owners.telegramUserId })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        return { cancelled: false };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      const now = new Date();
      const conditions = [
        eq(conversationBriefs.ownerId, input.ownerId),
        inArray(conversationBriefs.status, ["ARMED", "PENDING_CONFIRMATION"])
      ];
      if (input.briefId) {
        conditions.push(eq(conversationBriefs.id, input.briefId));
      }

      const updated = await tx
        .update(conversationBriefs)
        .set({
          status: "CANCELLED",
          confirmationExpiresAt: null,
          cancelledAt: now,
          updatedAt: now
        })
        .where(and(...conditions))
        .returning({ id: conversationBriefs.id });

      return { cancelled: updated.length > 0 };
    });
  }

  async confirmBriefCandidateAtomically(input: {
    updateId: number;
    ownerId: string;
    briefId: string;
    chatId: number;
  }): Promise<ConfirmBriefResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        return { outcome: "STALE", currentStatus: null, notificationId: null };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { outcome: "DEDUPLICATED" };
      }

      const now = new Date();
      const [brief] = await tx
        .select()
        .from(conversationBriefs)
        .where(
          and(
            eq(conversationBriefs.id, input.briefId),
            eq(conversationBriefs.ownerId, input.ownerId)
          )
        )
        .for("update");

      const insertNotif = async (key: string, text: string) => {
        const [notif] = await tx
          .insert(configNotifications)
          .values({
            ownerId: input.ownerId,
            chatId: input.chatId,
            idempotencyKey: key,
            kind: "SEND_MESSAGE",
            payloadJson: { text },
            status: "PENDING"
          })
          .onConflictDoNothing()
          .returning({ id: configNotifications.id });
        return notif?.id ?? null;
      };

      if (!brief || brief.status !== "PENDING_CONFIRMATION") {
        const notificationId = await insertNotif(
          `cfg:${input.updateId}:BRIEF_CONFIRM_STALE`,
          "This confirmation prompt is no longer active."
        );
        return {
          outcome: "STALE",
          currentStatus: brief?.status ?? null,
          notificationId
        };
      }

      if (brief.expiresAt.getTime() <= now.getTime()) {
        await tx
          .update(conversationBriefs)
          .set({
            status: "EXPIRED",
            confirmationExpiresAt: null,
            updatedAt: now
          })
          .where(eq(conversationBriefs.id, brief.id));
        const notificationId = await insertNotif(
          `cfg:${input.updateId}:BRIEF_CONFIRM_EXPIRED`,
          "This conversation brief has expired. Use /new_conversation to create a new one."
        );
        return { outcome: "EXPIRED", notificationId };
      }

      if (
        brief.confirmationExpiresAt &&
        brief.confirmationExpiresAt.getTime() <= now.getTime()
      ) {
        await tx
          .update(conversationBriefs)
          .set({
            status: "ARMED",
            businessConnectionId: null,
            contactId: null,
            claimedByMessageId: null,
            confirmationExpiresAt: null,
            updatedAt: now
          })
          .where(eq(conversationBriefs.id, brief.id));
        const notificationId = await insertNotif(
          `cfg:${input.updateId}:BRIEF_CONFIRM_TIMEOUT`,
          "That confirmation timed out, so your brief is back to waiting for your next new message."
        );
        return { outcome: "CONFIRMATION_EXPIRED", notificationId };
      }

      if (!brief.businessConnectionId || !brief.contactId) {
        return { outcome: "STALE", currentStatus: brief.status, notificationId: null };
      }

      const [conn] = await tx
        .select()
        .from(businessConnections)
        .where(
          and(
            eq(businessConnections.id, brief.businessConnectionId),
            eq(businessConnections.ownerId, input.ownerId)
          )
        );

      if (conn) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${conn.telegramConnectionId}`}, 0))`
        );
      }

      const [existingActive] = await tx
        .select({ id: conversationBriefs.id })
        .from(conversationBriefs)
        .where(
          and(
            eq(conversationBriefs.ownerId, input.ownerId),
            eq(conversationBriefs.businessConnectionId, brief.businessConnectionId),
            eq(conversationBriefs.contactId, brief.contactId),
            eq(conversationBriefs.status, "ACTIVE")
          )
        )
        .for("update");

      if (existingActive) {
        await tx
          .update(conversationBriefs)
          .set({
            status: "ARMED",
            businessConnectionId: null,
            contactId: null,
            claimedByMessageId: null,
            confirmationExpiresAt: null,
            updatedAt: now
          })
          .where(eq(conversationBriefs.id, brief.id));
        const notificationId = await insertNotif(
          `cfg:${input.updateId}:BRIEF_CONFIRM_CONFLICT`,
          "That conversation already has an active brief, so it was not overwritten. Your new brief remains armed for another chat."
        );
        return { outcome: "CONFLICT_EXISTING_ACTIVE", notificationId };
      }

      await tx
        .update(conversationBriefs)
        .set({
          status: "ACTIVE",
          claimedAt: now,
          confirmationExpiresAt: null,
          updatedAt: now
        })
        .where(
          and(
            eq(conversationBriefs.id, brief.id),
            eq(conversationBriefs.status, "PENDING_CONFIRMATION")
          )
        );

      const [contactRow] = await tx
        .update(contacts)
        .set({ isPaused: false, pausedUntil: null, updatedAt: now })
        .where(
          and(
            eq(contacts.id, brief.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        )
        .returning({
          displayName: contacts.displayName,
          username: contacts.username,
          isPaused: contacts.isPaused
        });

      const recipientLabel = formatRecipientLabel({
        displayName: contactRow?.displayName ?? null,
        username: contactRow?.username ?? null
      });

      // Safely resume any early incoming CONTACT reply received after the exact claimed OWNER_MANUAL opener
      let resumedOutboxEventId: string | null = null;
      if (
        conn &&
        conn.status === "ACTIVE" &&
        conn.isEnabled &&
        conn.assistantEnabled &&
        conn.rightsJson.canReply &&
        owner.status === "ACTIVE" &&
        !contactRow?.isPaused
      ) {
        const [claimedMsg] = brief.claimedByMessageId
          ? await tx
              .select({
                id: messages.id,
                ownerId: messages.ownerId,
                businessConnectionId: messages.businessConnectionId,
                contactId: messages.contactId,
                senderRole: messages.senderRole,
                createdAt: messages.createdAt
              })
              .from(messages)
              .where(
                and(
                  eq(messages.id, brief.claimedByMessageId),
                  eq(messages.ownerId, input.ownerId),
                  eq(messages.businessConnectionId, brief.businessConnectionId),
                  eq(messages.contactId, brief.contactId),
                  eq(messages.senderRole, "OWNER_MANUAL")
                )
              )
              .limit(1)
          : [];

        if (!claimedMsg) {
          await tx.insert(auditLogs).values({
            ownerId: input.ownerId,
            actor: "SYSTEM",
            action: "CONVERSATION_BRIEF_EARLY_REPLY_SKIPPED_CLAIMED_MSG_MISMATCH",
            metadataJson: {
              briefId: brief.id,
              contactId: brief.contactId,
              businessConnectionId: brief.businessConnectionId,
              claimedByMessageId: brief.claimedByMessageId
            }
          });
        } else {
          const pendingIncoming = await tx
            .select({
              id: messages.id,
              text: messages.text,
              sentAt: messages.sentAt
            })
            .from(messages)
            .where(
              and(
                eq(messages.ownerId, input.ownerId),
                eq(messages.businessConnectionId, brief.businessConnectionId),
                eq(messages.contactId, brief.contactId),
                eq(messages.senderRole, "CONTACT"),
                eq(messages.isDeleted, false),
                gt(messages.createdAt, claimedMsg.createdAt)
              )
            )
            .orderBy(asc(messages.sentAt), asc(messages.telegramMessageId));

          const validIncoming = pendingIncoming.filter(
            (m) => typeof m.text === "string" && m.text.trim().length > 0
          );

          if (validIncoming.length > 0) {
            const [existingDraft] = await tx
              .select({ id: replyDrafts.id })
              .from(replyDrafts)
              .where(
                and(
                  eq(replyDrafts.ownerId, input.ownerId),
                  eq(replyDrafts.contactId, brief.contactId),
                  gt(replyDrafts.createdAt, claimedMsg.createdAt)
                )
              )
              .limit(1);

            if (!existingDraft) {
              const nowMs = now.getTime();
              const schedule = computeBurstSchedule({
                nowMs,
                existingBurstStartedAtMs: null,
                existingScheduledReplyAtMs: null,
                existingBurstIsUrgent: false,
                isUrgent: false,
                config: {
                  burstWindowSec: owner.burstWindowSec,
                  maxWaitSec: owner.maxWaitSec
                }
              });
              const latestMsg = validIncoming[validIncoming.length - 1]!;

              const [burst] = await tx
                .insert(conversationBursts)
                .values({
                  ownerId: input.ownerId,
                  businessConnectionId: brief.businessConnectionId,
                  contactId: brief.contactId,
                  status: "PENDING_BURST",
                  generation: 1,
                  isUrgent: false,
                  burstStartedAt: new Date(schedule.burstStartedAtMs),
                  scheduledReplyAt: new Date(schedule.scheduledReplyAtMs),
                  maxWaitAt: new Date(schedule.maxWaitAtMs),
                  lastMessageId: latestMsg.id,
                  updatedAt: now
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
                    isUrgent: false,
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
                    lastMessageId: latestMsg.id,
                    updatedAt: now
                  }
                })
                .returning({
                  id: conversationBursts.id,
                  generation: conversationBursts.generation
                });

              for (const m of validIncoming) {
                await tx
                  .insert(burstMessages)
                  .values({
                    ownerId: input.ownerId,
                    businessConnectionId: brief.businessConnectionId,
                    burstId: burst!.id,
                    generation: burst!.generation,
                    messageId: m.id
                  })
                  .onConflictDoNothing();
              }

              const [outbox] = await tx
                .insert(outboxEvents)
                .values({
                  ownerId: input.ownerId,
                  contactId: brief.contactId,
                  businessConnectionId: brief.businessConnectionId,
                  eventType: "CONTACT_MSG",
                  payloadJson: {
                    businessConnectionId: brief.businessConnectionId,
                    messageId: latestMsg.id,
                    generation: burst!.generation,
                    receivedAtMs: nowMs,
                    burstStartedAtMs: schedule.burstStartedAtMs,
                    scheduledReplyAtMs: schedule.scheduledReplyAtMs,
                    maxWaitAtMs: schedule.maxWaitAtMs,
                    isUrgent: false
                  },
                  status: "PENDING"
                })
                .returning({ id: outboxEvents.id });

              resumedOutboxEventId = outbox?.id ?? null;
            }
          }
        }
      }

      const notificationId = await insertNotif(
        `cfg:${input.updateId}:BRIEF_ACTIVATED`,
        `Brief activated for ${recipientLabel}! QoqerRizz will use it for their replies in ${owner.replyMode} mode.`
      );

      return {
        outcome: "ACTIVATED",
        briefId: brief.id,
        recipientLabel,
        resumedOutboxEventId,
        notificationId
      };
    });
  }

  async declineBriefCandidateAtomically(input: {
    updateId: number;
    ownerId: string;
    briefId: string;
    chatId: number;
  }): Promise<DeclineBriefResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({ id: owners.id, telegramUserId: owners.telegramUserId })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        return { outcome: "STALE", currentStatus: null, notificationId: null };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { outcome: "DEDUPLICATED" };
      }

      const now = new Date();
      const [brief] = await tx
        .select()
        .from(conversationBriefs)
        .where(
          and(
            eq(conversationBriefs.id, input.briefId),
            eq(conversationBriefs.ownerId, input.ownerId)
          )
        )
        .for("update");

      const insertNotif = async (key: string, text: string) => {
        const [notif] = await tx
          .insert(configNotifications)
          .values({
            ownerId: input.ownerId,
            chatId: input.chatId,
            idempotencyKey: key,
            kind: "SEND_MESSAGE",
            payloadJson: { text },
            status: "PENDING"
          })
          .onConflictDoNothing()
          .returning({ id: configNotifications.id });
        return notif?.id ?? null;
      };

      if (!brief || brief.status !== "PENDING_CONFIRMATION") {
        const notificationId = await insertNotif(
          `cfg:${input.updateId}:BRIEF_DECLINE_STALE`,
          "This confirmation prompt is no longer active."
        );
        return {
          outcome: "STALE",
          currentStatus: brief?.status ?? null,
          notificationId
        };
      }

      if (brief.expiresAt.getTime() <= now.getTime()) {
        await tx
          .update(conversationBriefs)
          .set({
            status: "EXPIRED",
            confirmationExpiresAt: null,
            updatedAt: now
          })
          .where(eq(conversationBriefs.id, brief.id));
        const notificationId = await insertNotif(
          `cfg:${input.updateId}:BRIEF_DECLINE_EXPIRED`,
          "This conversation brief has expired."
        );
        return { outcome: "EXPIRED", notificationId };
      }

      await tx
        .update(conversationBriefs)
        .set({
          status: "ARMED",
          businessConnectionId: null,
          contactId: null,
          claimedByMessageId: null,
          confirmationExpiresAt: null,
          updatedAt: now
        })
        .where(
          and(
            eq(conversationBriefs.id, brief.id),
            eq(conversationBriefs.status, "PENDING_CONFIRMATION")
          )
        );

      const notificationId = await insertNotif(
        `cfg:${input.updateId}:BRIEF_DECLINED`,
        "Okay, keeping your brief armed and waiting for your next new message."
      );

      return { outcome: "DECLINED", briefId: brief.id, notificationId };
    });
  }

  async getArmedBriefForOwner(
    ownerId: string
  ): Promise<ConversationBriefRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const now = new Date();
    const [row] = await db
      .select()
      .from(conversationBriefs)
      .where(
        and(
          eq(conversationBriefs.ownerId, ownerId),
          inArray(conversationBriefs.status, ["ARMED", "PENDING_CONFIRMATION"]),
          gt(conversationBriefs.expiresAt, now)
        )
      )
      .limit(1);

    return row ? toBriefRecord(row) : null;
  }

  async getActiveBriefForConversation(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
  }): Promise<ConversationBriefRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(conversationBriefs)
      .where(
        and(
          eq(conversationBriefs.ownerId, input.ownerId),
          eq(conversationBriefs.businessConnectionId, input.businessConnectionId),
          eq(conversationBriefs.contactId, input.contactId),
          eq(conversationBriefs.status, "ACTIVE")
        )
      )
      .limit(1);

    return row ? toBriefRecord(row) : null;
  }

  async isBriefPendingConfirmation(briefId: string): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const now = new Date();
    const [row] = await db
      .select({ id: conversationBriefs.id })
      .from(conversationBriefs)
      .where(
        and(
          eq(conversationBriefs.id, briefId),
          eq(conversationBriefs.status, "PENDING_CONFIRMATION"),
          gt(conversationBriefs.expiresAt, now),
          or(
            isNull(conversationBriefs.confirmationExpiresAt),
            gt(conversationBriefs.confirmationExpiresAt, now)
          )
        )
      )
      .limit(1);

    return Boolean(row);
  }

  async upsertContactBriefAtomically(input: {
    ownerId: string;
    contactId: string;
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
  }): Promise<
    | { outcome: "UPSERTED"; brief: ConversationBriefRecord }
    | { outcome: "NOT_FOUND" | "NO_ACTIVE_CONNECTION" | "AMBIGUOUS_CONNECTION" }
  > {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({ id: owners.id, telegramUserId: owners.telegramUserId })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        return { outcome: "NOT_FOUND" };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      const [contact] = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        )
        .for("update");

      if (!contact) {
        return { outcome: "NOT_FOUND" };
      }

      const activeContactConns = await tx
        .select({ id: businessConnections.id })
        .from(connectionConversations)
        .innerJoin(
          businessConnections,
          and(
            eq(
              businessConnections.id,
              connectionConversations.businessConnectionId
            ),
            eq(businessConnections.ownerId, input.ownerId)
          )
        )
        .where(
          and(
            eq(connectionConversations.ownerId, input.ownerId),
            eq(connectionConversations.contactId, contact.id),
            eq(businessConnections.status, "ACTIVE"),
            eq(businessConnections.isEnabled, true)
          )
        )
        .limit(2);

      if (activeContactConns.length === 0) {
        return { outcome: "NO_ACTIVE_CONNECTION" };
      }

      if (activeContactConns.length > 1) {
        return { outcome: "AMBIGUOUS_CONNECTION" };
      }

      const conn = activeContactConns[0]!;

      const now = new Date();
      await tx
        .update(conversationBriefs)
        .set({ status: "CANCELLED", cancelledAt: now, updatedAt: now })
        .where(
          and(
            eq(conversationBriefs.ownerId, input.ownerId),
            eq(conversationBriefs.businessConnectionId, conn.id),
            eq(conversationBriefs.contactId, contact.id),
            inArray(conversationBriefs.status, ["ACTIVE", "PENDING_CONFIRMATION"])
          )
        );

      const [inserted] = await tx
        .insert(conversationBriefs)
        .values({
          ownerId: input.ownerId,
          businessConnectionId: conn.id,
          contactId: contact.id,
          status: "ACTIVE",
          goal: input.goal,
          desiredStyle: input.desiredStyle,
          backgroundContext: input.backgroundContext,
          boundaries: input.boundaries,
          expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
          createdAt: now,
          updatedAt: now
        })
        .returning();

      return { outcome: "UPSERTED", brief: toBriefRecord(inserted!) };
    });
  }

  async cancelBriefByIdAtomically(input: {
    ownerId: string;
    briefId: string;
  }): Promise<{ cancelled: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({ id: owners.id, telegramUserId: owners.telegramUserId })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        return { cancelled: false };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      const now = new Date();
      const updated = await tx
        .update(conversationBriefs)
        .set({ status: "CANCELLED", cancelledAt: now, updatedAt: now })
        .where(
          and(
            eq(conversationBriefs.id, input.briefId),
            eq(conversationBriefs.ownerId, input.ownerId),
            inArray(conversationBriefs.status, [
              "ARMED",
              "PENDING_CONFIRMATION",
              "ACTIVE"
            ])
          )
        )
        .returning({ id: conversationBriefs.id });

      return { cancelled: updated.length > 0 };
    });
  }
}

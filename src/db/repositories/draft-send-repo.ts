import { and, asc, eq, sql } from "drizzle-orm";
import {
  isBoundaryAssessmentAutoSendAllowed,
  isConversationalMoveAutoSendAllowed,
  isOneTimeNoContactAck
} from "../../ports/ai-provider.js";
import { createHttpDb, withTransaction } from "../index.js";
import {
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  outboxEvents,
  owners,
  replyDrafts
} from "../schema.js";
import type {
  DraftSendAuthorizationResult,
  DraftSendRepository
} from "../../ports/repositories.js";

const TWENTY_FOUR_HOURS_MINUS_60S_MS = (24 * 60 * 60 - 60) * 1000;

export class DrizzleDraftSendRepository implements DraftSendRepository {
  constructor(private readonly databaseUrl: string) {}

  async authorizeDraftSendAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    leaseDurationSec: number;
  }): Promise<DraftSendAuthorizationResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      // Canonical lock order: 1) outbox_events, 2) reply_drafts
      const [outbox] = await tx
        .select()
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.id, input.outboxEventId),
            eq(outboxEvents.eventType, "SEND_DRAFT"),
            eq(outboxEvents.replyDraftId, input.draftId),
            eq(outboxEvents.leaseToken, input.outboxLeaseToken),
            eq(outboxEvents.status, "PENDING")
          )
        )
        .for("update");

      if (!outbox) {
        return { outcome: "SKIPPED" };
      }

      const [draft] = await tx
        .select()
        .from(replyDrafts)
        .where(eq(replyDrafts.id, input.draftId))
        .for("update");

      if (!draft || draft.status !== "READY_TO_SEND") {
        return { outcome: "SKIPPED" };
      }

      // Sample PostgreSQL clock_timestamp() after acquiring FOR UPDATE locks
      const [clockRow] = await tx
        .execute(sql`SELECT EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS now_ms`)
        .then((res) => res.rows as Array<{ now_ms: string | number }>);

      if (!clockRow || clockRow.now_ms === undefined || clockRow.now_ms === null) {
        throw new Error("PostgreSQL clock_timestamp() query returned no row");
      }

      const dbNowMs = Number(clockRow.now_ms);
      if (!Number.isFinite(dbNowMs)) {
        throw new Error(
          `Invalid PostgreSQL clock_timestamp() value: ${String(clockRow.now_ms)}`
        );
      }
      const dbNow = new Date(dbNowMs);

      if (draft.leaseUntil && draft.leaseUntil.getTime() > dbNowMs) {
        // Active lease held by another worker: never cancel
        return { outcome: "ACTIVE_LEASE_CONTENTION" };
      }

      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.id, draft.ownerId))
        .for("update");

      const [conn] = await tx
        .select()
        .from(businessConnections)
        .where(eq(businessConnections.id, draft.businessConnectionId));

      const [contact] = await tx
        .select()
        .from(contacts)
        .where(eq(contacts.id, draft.contactId));

      const [conv] = await tx
        .select()
        .from(connectionConversations)
        .where(
          and(
            eq(connectionConversations.ownerId, draft.ownerId),
            eq(
              connectionConversations.businessConnectionId,
              draft.businessConnectionId
            ),
            eq(connectionConversations.contactId, draft.contactId)
          )
        );

      const cutoffMs = dbNowMs - TWENTY_FOUR_HOURS_MINUS_60S_MS;
      const windowValid =
        conv?.lastIncomingCustomerMsgAt !== null &&
        conv?.lastIncomingCustomerMsgAt !== undefined &&
        conv.lastIncomingCustomerMsgAt.getTime() >= cutoffMs;

      const contactNotPaused =
        contact !== undefined &&
        !contact.isPaused &&
        (contact.pausedUntil === null ||
          contact.pausedUntil === undefined ||
          contact.pausedUntil.getTime() <= dbNowMs);

      const analysis = draft.analysisJson as Record<string, unknown> | null;
      const isNoContactAck = isOneTimeNoContactAck(analysis);
      const modeValid =
        draft.originMode !== "AUTO" ||
        owner?.replyMode === "AUTO" ||
        isNoContactAck;

      const moveAutoEligible =
        draft.originMode !== "AUTO" ||
        isConversationalMoveAutoSendAllowed(analysis?.conversationalMove) ||
        isNoContactAck;
      const boundaryAutoEligible =
        draft.originMode !== "AUTO" ||
        isBoundaryAssessmentAutoSendAllowed(analysis?.boundaryAssessment) ||
        isNoContactAck;

      const isEligible =
        owner?.status === "ACTIVE" &&
        modeValid &&
        moveAutoEligible &&
        boundaryAutoEligible &&
        conn?.status === "ACTIVE" &&
        conn.isEnabled === true &&
        conn.assistantEnabled === true &&
        conn.rightsJson.canReply === true &&
        contactNotPaused &&
        windowValid;

      if (!isEligible) {
        const staleReason = !modeValid
          ? "owner_reply_mode_changed"
          : !windowValid
            ? "telegram_24h_window_expired"
            : contact !== undefined && !contactNotPaused
              ? "contact_paused"
              : !moveAutoEligible
                ? "move_not_auto_sendable"
                : !boundaryAutoEligible
                  ? "boundary_not_auto_sendable"
                  : "owner_or_connection_ineligible";

        await tx
          .update(replyDrafts)
          .set({
            status: "CANCELLED_STALE",
            staleReason,
            leaseUntil: null,
            leaseToken: null,
            updatedAt: new Date()
          })
          .where(
            and(
              eq(replyDrafts.id, draft.id),
              eq(replyDrafts.status, "READY_TO_SEND")
            )
          );

        await tx
          .update(outboxEvents)
          .set({
            status: "CANCELLED",
            lastError: staleReason,
            leaseUntil: null,
            leaseToken: null
          })
          .where(
            and(
              eq(outboxEvents.id, outbox.id),
              eq(outboxEvents.leaseToken, input.outboxLeaseToken)
            )
          );

        let cancelNotificationId: string | null = null;
        if (owner?.configChatId && !windowValid) {
          const [notif] = await tx
            .insert(configNotifications)
            .values({
              ownerId: owner.id,
              chatId: owner.configChatId,
              idempotencyKey: `outbox:${outbox.id}:24H_EXPIRED`,
              kind: "SEND_MESSAGE",
              payloadJson: {
                text: "A pending reply was cancelled because Telegram's 24-hour customer reply window expired. Please reply manually in Telegram if needed."
              },
              status: "PENDING"
            })
            .onConflictDoNothing()
            .returning({ id: configNotifications.id });
          cancelNotificationId = notif?.id ?? null;
        }

        return {
          outcome: "CANCELLED_INELIGIBLE",
          cancelNotificationId
        };
      }

      // Single authorization point: increment BOTH outbox.attempts and draft.attempt_count once
      const leaseUntil = new Date(dbNowMs + input.leaseDurationSec * 1000);

      await tx
        .update(outboxEvents)
        .set({
          attempts: outbox.attempts + 1
        })
        .where(
          and(
            eq(outboxEvents.id, outbox.id),
            eq(outboxEvents.leaseToken, input.outboxLeaseToken)
          )
        );

      const nextAttemptCount = draft.attemptCount + 1;
      await tx
        .update(replyDrafts)
        .set({
          status: "SENDING",
          deliveryStartedAt: dbNow,
          leaseUntil,
          leaseToken: input.sendLeaseToken,
          attemptCount: nextAttemptCount,
          updatedAt: dbNow
        })
        .where(
          and(
            eq(replyDrafts.id, draft.id),
            eq(replyDrafts.status, "READY_TO_SEND")
          )
        );

      return {
        outcome: "AUTHORIZED",
        draft: {
          id: draft.id,
          ownerId: draft.ownerId,
          contactId: draft.contactId,
          businessConnectionId: draft.businessConnectionId,
          telegramConnectionId: conn.telegramConnectionId,
          contactTelegramChatId: contact.telegramChatId,
          draftText: draft.draftText,
          replyToTelegramMsgId: draft.replyToTelegramMsgId,
          attemptCount: nextAttemptCount
        }
      };
    });
  }

  async markDraftSentAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    telegramMessageId: number;
  }): Promise<boolean> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [outbox] = await tx
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.id, input.outboxEventId),
            eq(outboxEvents.leaseToken, input.outboxLeaseToken)
          )
        )
        .for("update");

      if (!outbox) {
        return false;
      }

      const [draft] = await tx
        .update(replyDrafts)
        .set({
          status: "SENT",
          sentTelegramMessageId: input.telegramMessageId,
          leaseUntil: null,
          leaseToken: null,
          updatedAt: new Date()
        })
        .where(
          and(
            eq(replyDrafts.id, input.draftId),
            eq(replyDrafts.status, "SENDING"),
            eq(replyDrafts.leaseToken, input.sendLeaseToken)
          )
        )
        .returning({ id: replyDrafts.id });

      if (!draft) {
        return false;
      }

      await tx
        .update(outboxEvents)
        .set({
          status: "DELIVERED",
          deliveredAt: new Date(),
          leaseUntil: null,
          leaseToken: null
        })
        .where(eq(outboxEvents.id, outbox.id));

      return true;
    });
  }

  async handleDraft429Atomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    retryAfterSec: number;
    maxAttempts: number;
    description: string;
  }): Promise<{ markedPermanent: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [outbox] = await tx
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.id, input.outboxEventId),
            eq(outboxEvents.leaseToken, input.outboxLeaseToken)
          )
        )
        .for("update");

      if (!outbox) {
        return { markedPermanent: false };
      }

      const [draft] = await tx
        .select({ id: replyDrafts.id, attemptCount: replyDrafts.attemptCount })
        .from(replyDrafts)
        .where(
          and(
            eq(replyDrafts.id, input.draftId),
            eq(replyDrafts.status, "SENDING"),
            eq(replyDrafts.leaseToken, input.sendLeaseToken)
          )
        )
        .for("update");

      if (!draft) {
        return { markedPermanent: false };
      }

      // Attempts already incremented at READY_TO_SEND -> SENDING; do NOT increment again
      const markedPermanent = draft.attemptCount >= input.maxAttempts;
      const retryAt = new Date(Date.now() + (input.retryAfterSec + 1) * 1000);
      const errMsg = `429:${input.description}`.slice(0, 500);

      await tx
        .update(replyDrafts)
        .set({
          status: markedPermanent ? "FAILED_PERMANENT" : "FAILED_RETRYABLE",
          nextRetryAt: markedPermanent ? null : retryAt,
          lastError: errMsg,
          leaseUntil: null,
          leaseToken: null,
          updatedAt: new Date()
        })
        .where(eq(replyDrafts.id, draft.id));

      await tx
        .update(outboxEvents)
        .set({
          status: markedPermanent ? "FAILED_PERMANENT" : "WAITING_RETRY",
          nextRetryAt: markedPermanent ? null : retryAt,
          lastError: errMsg,
          leaseUntil: null,
          leaseToken: null
        })
        .where(eq(outboxEvents.id, outbox.id));

      return { markedPermanent };
    });
  }

  async handleDraftPermanentFailureAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    is24hWindowRejection: boolean;
    error: string;
  }): Promise<{ notificationId: string | null }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [outbox] = await tx
        .select({ id: outboxEvents.id, ownerId: outboxEvents.ownerId })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.id, input.outboxEventId),
            eq(outboxEvents.leaseToken, input.outboxLeaseToken)
          )
        )
        .for("update");

      if (!outbox) {
        return { notificationId: null };
      }

      const [draft] = await tx
        .update(replyDrafts)
        .set({
          status: "FAILED_PERMANENT",
          lastError: input.error.slice(0, 500),
          leaseUntil: null,
          leaseToken: null,
          updatedAt: new Date()
        })
        .where(
          and(
            eq(replyDrafts.id, input.draftId),
            eq(replyDrafts.status, "SENDING"),
            eq(replyDrafts.leaseToken, input.sendLeaseToken)
          )
        )
        .returning({ id: replyDrafts.id, ownerId: replyDrafts.ownerId });

      if (!draft) {
        return { notificationId: null };
      }

      await tx
        .update(outboxEvents)
        .set({
          status: "CANCELLED",
          lastError: input.error.slice(0, 500),
          leaseUntil: null,
          leaseToken: null
        })
        .where(eq(outboxEvents.id, outbox.id));

      let notificationId: string | null = null;
      if (input.is24hWindowRejection) {
        const [owner] = await tx
          .select({ configChatId: owners.configChatId })
          .from(owners)
          .where(eq(owners.id, draft.ownerId));

        if (owner?.configChatId) {
          const [notif] = await tx
            .insert(configNotifications)
            .values({
              ownerId: draft.ownerId,
              chatId: owner.configChatId,
              idempotencyKey: `outbox:${outbox.id}:TG_24H_REJECTED`,
              kind: "SEND_MESSAGE",
              payloadJson: {
                text: "Telegram rejected a reply because the 24-hour customer reply window is no longer active. Please reply manually in Telegram."
              },
              status: "PENDING"
            })
            .onConflictDoNothing()
            .returning({ id: configNotifications.id });
          notificationId = notif?.id ?? null;
        }
      }

      return { notificationId };
    });
  }

  async handleDraftUncertainAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    reason: string;
  }): Promise<boolean> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [outbox] = await tx
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.id, input.outboxEventId),
            eq(outboxEvents.leaseToken, input.outboxLeaseToken)
          )
        )
        .for("update");

      if (!outbox) {
        return false;
      }

      const [draft] = await tx
        .update(replyDrafts)
        .set({
          status: "DELIVERY_UNKNOWN",
          lastError: input.reason.slice(0, 500),
          leaseUntil: null,
          leaseToken: null,
          updatedAt: new Date()
        })
        .where(
          and(
            eq(replyDrafts.id, input.draftId),
            eq(replyDrafts.status, "SENDING"),
            eq(replyDrafts.leaseToken, input.sendLeaseToken)
          )
        )
        .returning({ id: replyDrafts.id });

      if (!draft) {
        return false;
      }

      await tx
        .update(outboxEvents)
        .set({
          status: "CANCELLED",
          lastError: `delivery_unknown:${input.reason}`.slice(0, 500),
          leaseUntil: null,
          leaseToken: null
        })
        .where(eq(outboxEvents.id, outbox.id));

      return true;
    });
  }

  async reactivateDueRetryAtomically(input: {
    outboxEventId: string;
    draftId: string;
  }): Promise<{ reactivated: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      // Canonical lock order: 1) outbox_events, 2) reply_drafts
      const [outbox] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, input.outboxEventId))
        .for("update");

      const [draft] = await tx
        .select()
        .from(replyDrafts)
        .where(eq(replyDrafts.id, input.draftId))
        .for("update");

      if (!outbox || !draft || outbox.replyDraftId !== draft.id) {
        return { reactivated: false };
      }

      const [clockRow] = await tx
        .execute(sql`SELECT EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS now_ms`)
        .then((res) => res.rows as Array<{ now_ms: string | number }>);

      if (!clockRow || clockRow.now_ms === undefined || clockRow.now_ms === null) {
        throw new Error("PostgreSQL clock_timestamp() query returned no row");
      }

      const dbNowMs = Number(clockRow.now_ms);
      if (!Number.isFinite(dbNowMs)) {
        throw new Error(
          `Invalid PostgreSQL clock_timestamp() value: ${String(clockRow.now_ms)}`
        );
      }

      const outboxDue =
        outbox.status === "WAITING_RETRY" &&
        outbox.nextRetryAt !== null &&
        outbox.nextRetryAt.getTime() <= dbNowMs &&
        (outbox.leaseUntil === null || outbox.leaseUntil.getTime() < dbNowMs);

      const draftDue =
        draft.status === "FAILED_RETRYABLE" &&
        draft.nextRetryAt !== null &&
        draft.nextRetryAt.getTime() <= dbNowMs &&
        (draft.leaseUntil === null || draft.leaseUntil.getTime() < dbNowMs);

      if (!outboxDue || !draftDue) {
        return { reactivated: false };
      }

      await tx
        .update(outboxEvents)
        .set({
          status: "PENDING",
          nextRetryAt: null,
          leaseUntil: null,
          leaseToken: null
        })
        .where(eq(outboxEvents.id, outbox.id));

      await tx
        .update(replyDrafts)
        .set({
          status: "READY_TO_SEND",
          nextRetryAt: null,
          leaseUntil: null,
          leaseToken: null,
          updatedAt: new Date()
        })
        .where(eq(replyDrafts.id, draft.id));

      return { reactivated: true };
    });
  }

  async findDueWaitingRetries(
    limit: number
  ): Promise<Array<{ outboxEventId: string; draftId: string }>> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select({
        outboxEventId: outboxEvents.id,
        draftId: outboxEvents.replyDraftId
      })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.status, "WAITING_RETRY"),
          sql`${outboxEvents.replyDraftId} IS NOT NULL`,
          sql`${outboxEvents.nextRetryAt} <= now()`
        )
      )
      .orderBy(asc(outboxEvents.nextRetryAt))
      .limit(limit);

    return rows
      .filter((r): r is { outboxEventId: string; draftId: string } =>
        Boolean(r.draftId)
      );
  }

  async recoverExpiredSendingDrafts(): Promise<number> {
    return withTransaction(this.databaseUrl, async (tx) => {
      // Step 1: Discover candidate expired draft IDs WITHOUT FOR UPDATE
      const candidateDrafts = await tx
        .select({ id: replyDrafts.id })
        .from(replyDrafts)
        .where(
          and(
            eq(replyDrafts.status, "SENDING"),
            sql`${replyDrafts.leaseUntil} < now()`
          )
        );

      if (candidateDrafts.length === 0) {
        return 0;
      }

      const candidateIds = candidateDrafts.map((d) => d.id);

      // Step 2: Canonical lock order — lock outbox_events FIRST, then reply_drafts SECOND
      await tx
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
          and(
            sql`${outboxEvents.replyDraftId} IN (${sql.join(
              candidateIds.map((id) => sql`${id}`),
              sql`, `
            )})`,
            eq(outboxEvents.status, "PENDING")
          )
        )
        .for("update");

      const lockedExpiredDrafts = await tx
        .select({ id: replyDrafts.id })
        .from(replyDrafts)
        .where(
          and(
            sql`${replyDrafts.id} IN (${sql.join(
              candidateIds.map((id) => sql`${id}`),
              sql`, `
            )})`,
            eq(replyDrafts.status, "SENDING"),
            sql`${replyDrafts.leaseUntil} < now()`
          )
        )
        .for("update");

      if (lockedExpiredDrafts.length === 0) {
        return 0;
      }

      const lockedIds = lockedExpiredDrafts.map((d) => d.id);

      await tx
        .update(outboxEvents)
        .set({
          status: "CANCELLED",
          lastError: "draft_sending_lease_expired",
          leaseUntil: null,
          leaseToken: null
        })
        .where(
          and(
            sql`${outboxEvents.replyDraftId} IN (${sql.join(
              lockedIds.map((id) => sql`${id}`),
              sql`, `
            )})`,
            eq(outboxEvents.status, "PENDING")
          )
        );

      await tx
        .update(replyDrafts)
        .set({
          status: "DELIVERY_UNKNOWN",
          lastError: "worker_crash_or_expired_sending_lease",
          leaseUntil: null,
          leaseToken: null,
          updatedAt: new Date()
        })
        .where(
          sql`${replyDrafts.id} IN (${sql.join(
            lockedIds.map((id) => sql`${id}`),
            sql`, `
          )})`
        );

      return lockedIds.length;
    });
  }
}

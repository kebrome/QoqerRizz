import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { createHttpDb, withTransaction } from "../index.js";
import {
  auditLogs,
  burstMessages,
  businessConnections,
  connectionConversations,
  contacts,
  conversationBursts,
  messages,
  owners
} from "../schema.js";
import { DEFAULT_TIMING } from "../../config/defaults.js";
import type {
  AuthoritativeBurstStateResult,
  BurstClaimResult,
  BurstRepository,
  ValidateLeaseResult
} from "../../ports/repositories.js";

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export class DrizzleBurstRepository implements BurstRepository {
  constructor(private readonly databaseUrl: string) {}

  async claimForProcessing(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
    leaseToken: string;
    leaseDurationSec: number;
  }): Promise<BurstClaimResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      // 1. Acquire row lock first so lock-wait time cannot make the clock sample stale
      const [burst] = await tx
        .select()
        .from(conversationBursts)
        .where(
          and(
            eq(conversationBursts.ownerId, input.ownerId),
            eq(
              conversationBursts.businessConnectionId,
              input.businessConnectionId
            ),
            eq(conversationBursts.contactId, input.contactId)
          )
        )
        .for("update");

      if (!burst) {
        return { outcome: "NOT_PENDING", status: null };
      }

      // 2. Sample PostgreSQL clock_timestamp() once after acquiring FOR UPDATE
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
      const newLeaseUntil = new Date(dbNowMs + input.leaseDurationSec * 1000);

      if (burst.generation > input.expectedGeneration) {
        return {
          outcome: "STALE_OR_SUPERSEDED",
          currentGeneration: burst.generation,
          status: burst.status
        };
      }

      if (burst.generation < input.expectedGeneration) {
        return {
          outcome: "INTERNAL_STATE_ERROR",
          reason: `db_generation_${burst.generation}_lt_expected_${input.expectedGeneration}`
        };
      }

      const hasActiveLease =
        burst.processingLeaseUntil !== null &&
        burst.processingLeaseUntil.getTime() > dbNowMs;

      if (
        burst.status === "IDLE" ||
        burst.status === "CANCELLED_BY_OWNER" ||
        burst.status === "FAILED"
      ) {
        if (hasActiveLease) {
          return {
            outcome: "INTERNAL_STATE_ERROR",
            reason: `active_lease_on_${burst.status}`
          };
        }
        return { outcome: "NOT_PENDING", status: burst.status };
      }

      if (burst.status === "PROCESSING") {
        if (hasActiveLease) {
          return {
            outcome: "ALREADY_PROCESSING",
            generation: burst.generation,
            leaseUntil: burst.processingLeaseUntil!,
            remainingLeaseMs: Math.max(
              0,
              burst.processingLeaseUntil!.getTime() - dbNowMs
            )
          };
        }
        return {
          outcome: "RECOVERY_REQUIRED",
          generation: burst.generation,
          leaseUntil: burst.processingLeaseUntil
        };
      }

      if (burst.status !== "PENDING_BURST") {
        return {
          outcome: "INTERNAL_STATE_ERROR",
          reason: `unrecognized_status:${String(burst.status)}`
        };
      }

      if (hasActiveLease) {
        return {
          outcome: "RETRYABLE_CONFLICT",
          reason: "active_processing_lease_on_pending_burst"
        };
      }

      if (burst.attemptCount >= DEFAULT_TIMING.burstMaxAttempts) {
        await tx
          .update(conversationBursts)
          .set({
            status: "FAILED",
            processingLeaseUntil: null,
            processingLeaseToken: null,
            lastFailureCode: burst.lastFailureCode ?? "MAX_ATTEMPTS_EXHAUSTED",
            lastFailureReason:
              burst.lastFailureReason ?? "max_attempts_exhausted",
            lastFailureAt: burst.lastFailureAt ?? dbNow,
            failedAt: burst.failedAt ?? dbNow,
            updatedAt: dbNow
          })
          .where(
            and(
              eq(conversationBursts.id, burst.id),
              eq(conversationBursts.status, "PENDING_BURST"),
              eq(conversationBursts.generation, input.expectedGeneration)
            )
          );
        return { outcome: "NOT_PENDING", status: "FAILED" };
      }

      // Authoritative eligibility check inside the claim transaction
      const [owner] = await tx
        .select({
          status: owners.status,
          consentedAt: owners.consentedAt
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner || owner.status !== "ACTIVE" || !owner.consentedAt) {
        return { outcome: "INELIGIBLE", reason: "owner_inactive_or_unconsented" };
      }

      const [connection] = await tx
        .select({
          status: businessConnections.status,
          isEnabled: businessConnections.isEnabled,
          assistantEnabled: businessConnections.assistantEnabled,
          rightsJson: businessConnections.rightsJson
        })
        .from(businessConnections)
        .where(
          and(
            eq(businessConnections.id, input.businessConnectionId),
            eq(businessConnections.ownerId, input.ownerId)
          )
        );

      if (
        !connection ||
        connection.status !== "ACTIVE" ||
        !connection.isEnabled ||
        !connection.assistantEnabled ||
        !connection.rightsJson.canReply
      ) {
        return { outcome: "INELIGIBLE", reason: "connection_ineligible" };
      }

      const [contact] = await tx
        .select({
          isPaused: contacts.isPaused,
          pausedUntil: contacts.pausedUntil
        })
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        );

      if (
        !contact ||
        contact.isPaused ||
        (contact.pausedUntil !== null && contact.pausedUntil.getTime() > dbNowMs)
      ) {
        return { outcome: "INELIGIBLE", reason: "contact_paused" };
      }

      const [conv] = await tx
        .select({
          lastIncomingCustomerMsgAt:
            connectionConversations.lastIncomingCustomerMsgAt
        })
        .from(connectionConversations)
        .where(
          and(
            eq(connectionConversations.ownerId, input.ownerId),
            eq(
              connectionConversations.businessConnectionId,
              input.businessConnectionId
            ),
            eq(connectionConversations.contactId, input.contactId)
          )
        );

      const safetyMarginMs =
        DEFAULT_TIMING.deliveryUnknownReconcileGraceSec * 1000;
      if (
        !conv?.lastIncomingCustomerMsgAt ||
        dbNowMs - conv.lastIncomingCustomerMsgAt.getTime() >
          TWENTY_FOUR_HOURS_MS - safetyMarginMs
      ) {
        return { outcome: "INELIGIBLE", reason: "outside_24h_window" };
      }

      const [claimed] = await tx
        .update(conversationBursts)
        .set({
          status: "PROCESSING",
          attemptCount: burst.attemptCount + 1,
          processingLeaseToken: input.leaseToken,
          processingLeaseUntil: newLeaseUntil,
          updatedAt: dbNow
        })
        .where(
          and(
            eq(conversationBursts.id, burst.id),
            eq(conversationBursts.status, "PENDING_BURST"),
            eq(conversationBursts.generation, input.expectedGeneration),
            lt(conversationBursts.attemptCount, DEFAULT_TIMING.burstMaxAttempts),
            sql`(${conversationBursts.processingLeaseUntil} IS NULL OR ${conversationBursts.processingLeaseUntil} <= ${dbNow})`
          )
        )
        .returning();

      if (!claimed) {
        return {
          outcome: "RETRYABLE_CONFLICT",
          reason: "concurrent_claim_lost"
        };
      }

      return {
        outcome: "CLAIMED",
        burstId: claimed.id,
        generation: claimed.generation,
        leaseToken: input.leaseToken,
        leaseUntil: claimed.processingLeaseUntil!,
        burstStartedAt: claimed.burstStartedAt,
        isUrgent: claimed.isUrgent
      };
    });
  }

  async getAuthoritativeBurstState(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
  }): Promise<AuthoritativeBurstStateResult> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select({
        status: conversationBursts.status,
        generation: conversationBursts.generation,
        leaseActive: sql<boolean>`(${conversationBursts.processingLeaseUntil} IS NOT NULL AND ${conversationBursts.processingLeaseUntil} > now())`
      })
      .from(conversationBursts)
      .where(
        and(
          eq(conversationBursts.ownerId, input.ownerId),
          eq(
            conversationBursts.businessConnectionId,
            input.businessConnectionId
          ),
          eq(conversationBursts.contactId, input.contactId)
        )
      );

    if (!row) {
      return { outcome: "TERMINAL_OR_MISSING", status: null };
    }

    if (row.generation > input.expectedGeneration) {
      return {
        outcome: "SUPERSEDED",
        currentGeneration: row.generation,
        status: row.status
      };
    }

    if (
      row.status === "IDLE" ||
      row.status === "CANCELLED_BY_OWNER" ||
      row.status === "FAILED"
    ) {
      return { outcome: "TERMINAL_OR_MISSING", status: row.status };
    }

    if (row.status === "PENDING_BURST") {
      return { outcome: "PENDING_BURST", generation: row.generation };
    }

    return row.leaseActive
      ? { outcome: "ACTIVE_PROCESSING_LEASE", generation: row.generation }
      : { outcome: "EXPIRED_PROCESSING_LEASE", generation: row.generation };
  }

  async validateProcessingLease(input: {
    burstId: string;
    expectedGeneration: number;
    leaseToken: string;
  }): Promise<ValidateLeaseResult> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select({
        id: conversationBursts.id,
        remainingLeaseMs: sql<number>`GREATEST(0, EXTRACT(EPOCH FROM (${conversationBursts.processingLeaseUntil} - clock_timestamp())) * 1000)`
      })
      .from(conversationBursts)
      .where(
        and(
          eq(conversationBursts.id, input.burstId),
          eq(conversationBursts.status, "PROCESSING"),
          eq(conversationBursts.generation, input.expectedGeneration),
          eq(conversationBursts.processingLeaseToken, input.leaseToken),
          sql`${conversationBursts.processingLeaseUntil} > clock_timestamp()`
        )
      );

    if (!row) {
      return { valid: false };
    }

    return {
      valid: true,
      remainingLeaseMs: Math.max(0, Number(row.remainingLeaseMs ?? 0))
    };
  }

  async completeBurstProcessingAtomically(input: {
    burstId: string;
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
    leaseToken: string;
    auditMetadata: Record<string, unknown>;
  }): Promise<{ completed: boolean; messageCount: number }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [updated] = await tx
        .update(conversationBursts)
        .set({
          status: "IDLE",
          isUrgent: false,
          burstStartedAt: null,
          scheduledReplyAt: null,
          maxWaitAt: null,
          processingLeaseUntil: null,
          processingLeaseToken: null,
          updatedAt: new Date()
        })
        .where(
          and(
            eq(conversationBursts.id, input.burstId),
            eq(conversationBursts.status, "PROCESSING"),
            eq(conversationBursts.generation, input.expectedGeneration),
            eq(conversationBursts.processingLeaseToken, input.leaseToken),
            sql`${conversationBursts.processingLeaseUntil} > now()`
          )
        )
        .returning({ id: conversationBursts.id });

      if (!updated) {
        return { completed: false, messageCount: 0 };
      }

      await tx.insert(auditLogs).values({
        ownerId: input.ownerId,
        actor: "SYSTEM",
        action: "BURST_READY_AUDIT",
        metadataJson: {
          burstId: input.burstId,
          businessConnectionId: input.businessConnectionId,
          contactId: input.contactId,
          generation: input.expectedGeneration,
          ...input.auditMetadata
        }
      });

      return {
        completed: true,
        messageCount: Number(input.auditMetadata.messageCount ?? 0)
      };
    });
  }

  async releaseProcessingOnFailure(input: {
    burstId: string;
    expectedGeneration: number;
    leaseToken: string;
  }): Promise<{ released: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [updated] = await tx
        .update(conversationBursts)
        .set({
          status: "PENDING_BURST",
          processingLeaseUntil: null,
          processingLeaseToken: null,
          updatedAt: new Date()
        })
        .where(
          and(
            eq(conversationBursts.id, input.burstId),
            eq(conversationBursts.status, "PROCESSING"),
            eq(conversationBursts.generation, input.expectedGeneration),
            eq(conversationBursts.processingLeaseToken, input.leaseToken)
          )
        )
        .returning({ id: conversationBursts.id });

      return { released: Boolean(updated) };
    });
  }

  async recordProcessingFailureAtomically(input: {
    burstId: string;
    expectedGeneration: number;
    leaseToken: string;
    retryable: boolean;
    failureCode: string;
    failureReason: string;
    maxAttempts: number;
  }): Promise<{
    updated: boolean;
    terminal: boolean;
    attemptCount: number;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [burst] = await tx
        .select()
        .from(conversationBursts)
        .where(eq(conversationBursts.id, input.burstId))
        .for("update");

      if (!burst) {
        return { updated: false, terminal: true, attemptCount: 0 };
      }

      if (
        burst.status !== "PROCESSING" ||
        burst.generation !== input.expectedGeneration ||
        burst.processingLeaseToken !== input.leaseToken
      ) {
        const alreadyTerminal =
          burst.status === "FAILED" ||
          burst.status === "IDLE" ||
          burst.status === "CANCELLED_BY_OWNER";
        return {
          updated: false,
          terminal: alreadyTerminal,
          attemptCount: burst.attemptCount
        };
      }

      const [clockRow] = await tx
        .execute(sql`SELECT EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS now_ms`)
        .then((res) => res.rows as Array<{ now_ms: string | number }>);

      const dbNowMs =
        clockRow?.now_ms !== undefined && clockRow?.now_ms !== null
          ? Number(clockRow.now_ms)
          : Date.now();
      const dbNow = Number.isFinite(dbNowMs) ? new Date(dbNowMs) : new Date();

      const isTerminal = !input.retryable || burst.attemptCount >= input.maxAttempts;

      const [updated] = await tx
        .update(conversationBursts)
        .set({
          status: isTerminal ? "FAILED" : "PENDING_BURST",
          processingLeaseUntil: null,
          processingLeaseToken: null,
          lastFailureCode: input.failureCode,
          lastFailureReason: input.failureReason,
          lastFailureAt: dbNow,
          failedAt: isTerminal ? dbNow : null,
          updatedAt: dbNow
        })
        .where(
          and(
            eq(conversationBursts.id, input.burstId),
            eq(conversationBursts.status, "PROCESSING"),
            eq(conversationBursts.generation, input.expectedGeneration),
            eq(conversationBursts.processingLeaseToken, input.leaseToken)
          )
        )
        .returning({
          id: conversationBursts.id,
          attemptCount: conversationBursts.attemptCount
        });

      if (!updated) {
        return {
          updated: false,
          terminal: false,
          attemptCount: burst.attemptCount
        };
      }

      return {
        updated: true,
        terminal: isTerminal,
        attemptCount: updated.attemptCount
      };
    });
  }

  async listNonDeletedBurstMessages(input: {
    burstId: string;
    expectedGeneration: number;
  }): Promise<
    Array<{
      id: string;
      telegramMessageId: number;
      text: string | null;
      sentAt: Date;
    }>
  > {
    const db = createHttpDb(this.databaseUrl);
    return db
      .select({
        id: messages.id,
        telegramMessageId: messages.telegramMessageId,
        text: messages.text,
        sentAt: messages.sentAt
      })
      .from(burstMessages)
      .innerJoin(messages, eq(burstMessages.messageId, messages.id))
      .where(
        and(
          eq(burstMessages.burstId, input.burstId),
          eq(burstMessages.generation, input.expectedGeneration),
          eq(messages.senderRole, "CONTACT"),
          eq(messages.isDeleted, false)
        )
      )
      .orderBy(asc(messages.sentAt), asc(messages.telegramMessageId));
  }

  async listRecentConversationMessages(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    limit?: number;
  }) {
    const safeLimit = Math.min(Math.max(1, Math.floor(input.limit ?? 25)), 25);
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select({
        id: messages.id,
        telegramMessageId: messages.telegramMessageId,
        senderRole: messages.senderRole,
        text: messages.text,
        sentAt: messages.sentAt
      })
      .from(messages)
      .where(
        and(
          eq(messages.ownerId, input.ownerId),
          eq(messages.businessConnectionId, input.businessConnectionId),
          eq(messages.contactId, input.contactId),
          eq(messages.isDeleted, false)
        )
      )
      .orderBy(desc(messages.sentAt), desc(messages.telegramMessageId))
      .limit(safeLimit);

    return rows.reverse();
  }

  async getConversationParticipantContext(input: {
    ownerId: string;
    contactId: string;
  }): Promise<{
    ownerDefaultTone: string;
    contactDisplayName: string | null;
    contactUsername: string | null;
  } | null> {
    const db = createHttpDb(this.databaseUrl);
    const [[ownerRow], [contactRow]] = await Promise.all([
      db
        .select({ defaultNewContactTone: owners.defaultNewContactTone })
        .from(owners)
        .where(eq(owners.id, input.ownerId)),
      db
        .select({
          displayName: contacts.displayName,
          username: contacts.username
        })
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        )
    ]);

    if (!ownerRow) {
      return null;
    }

    return {
      ownerDefaultTone: ownerRow.defaultNewContactTone,
      contactDisplayName: contactRow?.displayName ?? null,
      contactUsername: contactRow?.username ?? null
    };
  }

  async findOverdueBursts(limit: number) {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select({
        burstId: conversationBursts.id,
        ownerId: conversationBursts.ownerId,
        businessConnectionId: conversationBursts.businessConnectionId,
        contactId: conversationBursts.contactId,
        status: conversationBursts.status,
        generation: conversationBursts.generation,
        burstStartedAt: conversationBursts.burstStartedAt,
        scheduledReplyAt: conversationBursts.scheduledReplyAt,
        maxWaitAt: conversationBursts.maxWaitAt,
        isUrgent: conversationBursts.isUrgent
      })
      .from(conversationBursts)
      .where(
        and(
          eq(conversationBursts.status, "PENDING_BURST"),
          sql`${conversationBursts.scheduledReplyAt} <= now()`
        )
      )
      .orderBy(asc(conversationBursts.scheduledReplyAt))
      .limit(limit);

    return rows;
  }

  async recoverExpiredProcessingBursts(limit: number) {
    return withTransaction(this.databaseUrl, async (tx) => {
      const candidates = await tx
        .select({ id: conversationBursts.id })
        .from(conversationBursts)
        .where(
          and(
            eq(conversationBursts.status, "PROCESSING"),
            sql`(${conversationBursts.processingLeaseUntil} IS NULL OR ${conversationBursts.processingLeaseUntil} <= now())`
          )
        )
        .orderBy(asc(conversationBursts.updatedAt))
        .limit(limit)
        .for("update", { skipLocked: true });

      if (candidates.length === 0) {
        return [];
      }

      const ids = candidates.map((c) => c.id);

      // Exhausted expired PROCESSING leases transition directly to terminal FAILED
      await tx
        .update(conversationBursts)
        .set({
          status: "FAILED",
          processingLeaseUntil: null,
          processingLeaseToken: null,
          lastFailureCode: sql`coalesce(${conversationBursts.lastFailureCode}, 'EXPIRED_LEASE_MAX_ATTEMPTS')`,
          lastFailureReason: sql`coalesce(${conversationBursts.lastFailureReason}, 'processing_lease_expired_after_max_attempts')`,
          lastFailureAt: sql`coalesce(${conversationBursts.lastFailureAt}, now())`,
          failedAt: sql`coalesce(${conversationBursts.failedAt}, now())`,
          updatedAt: new Date()
        })
        .where(
          and(
            inArray(conversationBursts.id, ids),
            eq(conversationBursts.status, "PROCESSING"),
            sql`${conversationBursts.attemptCount} >= ${DEFAULT_TIMING.burstMaxAttempts}`,
            sql`(${conversationBursts.processingLeaseUntil} IS NULL OR ${conversationBursts.processingLeaseUntil} <= now())`
          )
        );

      const recovered = await tx
        .update(conversationBursts)
        .set({
          status: "PENDING_BURST",
          processingLeaseUntil: null,
          processingLeaseToken: null,
          updatedAt: new Date()
        })
        .where(
          and(
            inArray(conversationBursts.id, ids),
            eq(conversationBursts.status, "PROCESSING"),
            lt(conversationBursts.attemptCount, DEFAULT_TIMING.burstMaxAttempts),
            sql`(${conversationBursts.processingLeaseUntil} IS NULL OR ${conversationBursts.processingLeaseUntil} <= now())`
          )
        )
        .returning({
          burstId: conversationBursts.id,
          ownerId: conversationBursts.ownerId,
          businessConnectionId: conversationBursts.businessConnectionId,
          contactId: conversationBursts.contactId,
          generation: conversationBursts.generation,
          burstStartedAt: conversationBursts.burstStartedAt,
          scheduledReplyAt: conversationBursts.scheduledReplyAt,
          maxWaitAt: conversationBursts.maxWaitAt,
          isUrgent: conversationBursts.isUrgent
        });

      return recovered;
    });
  }
}

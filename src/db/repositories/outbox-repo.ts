import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { createHttpDb, withTransaction } from "../index.js";
import {
  auditLogs,
  conversationBursts,
  outboxEvents,
  replyDrafts
} from "../schema.js";
import type { ConnectionStateSnapshot, OutboxEventRecord, OutboxRepository } from "../../ports/repositories.js";

function toOutboxRecord(
  row: typeof outboxEvents.$inferSelect
): OutboxEventRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    contactId: row.contactId,
    businessConnectionId: row.businessConnectionId,
    eventType: row.eventType,
    payloadJson: row.payloadJson,
    status: row.status,
    attempts: row.attempts,
    leaseToken: row.leaseToken,
    leaseUntil: row.leaseUntil
  };
}

export class DrizzleOutboxRepository implements OutboxRepository {
  constructor(private readonly databaseUrl: string) {}

  async claimWithLease(
    outboxEventId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<OutboxEventRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .update(outboxEvents)
      .set({
        leaseUntil: sql`now() + (${leaseDurationSec} * interval '1 second')`,
        leaseToken
      })
      .where(
        and(
          eq(outboxEvents.id, outboxEventId),
          eq(outboxEvents.status, "PENDING"),
          sql`(${outboxEvents.leaseUntil} IS NULL OR ${outboxEvents.leaseUntil} < now())`,
          sql`(${outboxEvents.nextRetryAt} IS NULL OR ${outboxEvents.nextRetryAt} <= now())`
        )
      )
      .returning();

    return rows[0] ? toOutboxRecord(rows[0]) : null;
  }

  async markDelivered(outboxEventId: string, leaseToken: string): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(outboxEvents)
      .set({
        status: "DELIVERED",
        deliveredAt: new Date(),
        leaseUntil: null,
        leaseToken: null
      })
      .where(
        and(
          eq(outboxEvents.id, outboxEventId),
          eq(outboxEvents.leaseToken, leaseToken)
        )
      )
      .returning({ id: outboxEvents.id });

    return updated.length > 0;
  }

  async releaseDeferred(outboxEventId: string, leaseToken: string): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(outboxEvents)
      .set({
        leaseUntil: null,
        leaseToken: null,
        nextRetryAt: null
      })
      .where(
        and(
          eq(outboxEvents.id, outboxEventId),
          eq(outboxEvents.leaseToken, leaseToken)
        )
      )
      .returning({ id: outboxEvents.id });

    return updated.length > 0;
  }

  async recordFailure(
    outboxEventId: string,
    leaseToken: string,
    errorMessage: string,
    maxAttempts: number,
    nextRetryAt: Date
  ): Promise<{ markedPermanent: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [row] = await tx
        .select({ attempts: outboxEvents.attempts })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.id, outboxEventId),
            eq(outboxEvents.leaseToken, leaseToken)
          )
        )
        .for("update");

      if (!row) {
        return { markedPermanent: false };
      }

      const nextAttempts = row.attempts + 1;
      const isPermanent = nextAttempts >= maxAttempts;

      await tx
        .update(outboxEvents)
        .set({
          attempts: nextAttempts,
          status: isPermanent ? "FAILED_PERMANENT" : "PENDING",
          nextRetryAt: isPermanent ? null : nextRetryAt,
          lastError: errorMessage.slice(0, 1000),
          leaseUntil: null,
          leaseToken: null
        })
        .where(
          and(
            eq(outboxEvents.id, outboxEventId),
            eq(outboxEvents.leaseToken, leaseToken)
          )
        );

      return { markedPermanent: isPermanent };
    });
  }

  async findById(outboxEventId: string): Promise<OutboxEventRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, outboxEventId));
    return row ? toOutboxRecord(row) : null;
  }

  async findPendingReady(limit: number): Promise<OutboxEventRecord[]> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.status, "PENDING"),
          sql`${outboxEvents.createdAt} < now() - interval '1 minute'`,
          sql`(${outboxEvents.leaseUntil} IS NULL OR ${outboxEvents.leaseUntil} < now())`,
          sql`(${outboxEvents.nextRetryAt} IS NULL OR ${outboxEvents.nextRetryAt} <= now())`
        )
      )
      .orderBy(asc(outboxEvents.createdAt))
      .limit(limit);

    return rows.map(toOutboxRecord);
  }

  async processConnectionChangedAtomically(
    outboxEventId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<{ processed: boolean; reason: string }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [claimed] = await tx
        .update(outboxEvents)
        .set({
          leaseUntil: sql`now() + (${leaseDurationSec} * interval '1 second')`,
          leaseToken
        })
        .where(
          and(
            eq(outboxEvents.id, outboxEventId),
            eq(outboxEvents.eventType, "CONNECTION_CHANGED"),
            eq(outboxEvents.status, "PENDING"),
            sql`(${outboxEvents.leaseUntil} IS NULL OR ${outboxEvents.leaseUntil} < now())`
          )
        )
        .returning();

      if (!claimed) {
        return { processed: false, reason: "already_delivered_or_leased" };
      }

      const payload = claimed.payloadJson as {
        newState?: ConnectionStateSnapshot;
        previousState?: ConnectionStateSnapshot | null;
      };

      const newState = payload.newState;
      const shouldHalt =
        newState !== undefined &&
        (newState.status !== "ACTIVE" || !newState.isEnabled || !newState.canReply);

      if (shouldHalt && claimed.ownerId && claimed.businessConnectionId) {
        await tx
          .update(conversationBursts)
          .set({
            status: "IDLE",
            generation: sql`${conversationBursts.generation} + 1`,
            updatedAt: new Date()
          })
          .where(
            and(
              eq(conversationBursts.ownerId, claimed.ownerId),
              inArray(conversationBursts.status, ["PENDING_BURST", "PROCESSING"])
            )
          );

        // Never touch DELIVERY_UNKNOWN drafts
        await tx
          .update(replyDrafts)
          .set({
            status: "CANCELLED_STALE",
            staleReason: "business_connection_disabled",
            updatedAt: new Date()
          })
          .where(
            and(
              eq(replyDrafts.ownerId, claimed.ownerId),
              eq(replyDrafts.businessConnectionId, claimed.businessConnectionId),
              inArray(replyDrafts.status, ["PENDING_APPROVAL", "READY_TO_SEND"])
            )
          );
      }

      if (claimed.ownerId) {
        await tx.insert(auditLogs).values({
          ownerId: claimed.ownerId,
          actor: "SYSTEM",
          action: shouldHalt
            ? "CONNECTION_DISABLED_OR_RESTRICTED"
            : "CONNECTION_STATE_UPDATED",
          metadataJson: {
            outboxEventId: claimed.id,
            businessConnectionId: claimed.businessConnectionId,
            previousState: payload.previousState ?? null,
            newState: payload.newState ?? null
          }
        });
      }

      await tx
        .update(outboxEvents)
        .set({
          status: "DELIVERED",
          deliveredAt: new Date(),
          leaseUntil: null,
          leaseToken: null
        })
        .where(
          and(
            eq(outboxEvents.id, claimed.id),
            eq(outboxEvents.leaseToken, leaseToken)
          )
        );

      return { processed: true, reason: "delivered" };
    });
  }

  async reconcileDlqEvent(
    outboxEventId: string,
    maxAttempts: number
  ): Promise<{
    action:
      | "ALREADY_RESOLVED"
      | "ACTIVE_LEASE"
      | "MARKED_PERMANENT"
      | "REQUEUED_FOR_CRON"
      | "NOT_FOUND";
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [row] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, outboxEventId))
        .for("update");

      if (!row) {
        return { action: "NOT_FOUND" };
      }

      if (row.status === "DELIVERED" || row.status === "FAILED_PERMANENT") {
        return { action: "ALREADY_RESOLVED" };
      }

      if (row.leaseUntil && row.leaseUntil.getTime() > Date.now()) {
        return { action: "ACTIVE_LEASE" };
      }

      if (row.attempts >= maxAttempts) {
        await tx
          .update(outboxEvents)
          .set({
            status: "FAILED_PERMANENT",
            lastError: "dlq_exhausted_after_max_attempts",
            leaseUntil: null,
            leaseToken: null
          })
          .where(eq(outboxEvents.id, row.id));
        return { action: "MARKED_PERMANENT" };
      }

      await tx
        .update(outboxEvents)
        .set({ nextRetryAt: new Date() })
        .where(eq(outboxEvents.id, row.id));

      return { action: "REQUEUED_FOR_CRON" };
    });
  }
}

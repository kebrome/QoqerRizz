import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { createHttpDb, withTransaction } from "../index.js";
import { configNotifications, deletionReceipts } from "../schema.js";
import type {
  ConfigNotificationRecord,
  DeletionReceiptRecord,
  EnqueueNotificationInput,
  NotificationRepository
} from "../../ports/repositories.js";

function toNotificationRecord(
  row: typeof configNotifications.$inferSelect
): ConfigNotificationRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    chatId: row.chatId,
    idempotencyKey: row.idempotencyKey,
    kind: row.kind,
    targetTelegramMessageId: row.targetTelegramMessageId,
    payloadJson: row.payloadJson,
    status: row.status,
    attempts: row.attempts,
    leaseToken: row.leaseToken,
    leaseUntil: row.leaseUntil
  };
}

function toReceiptRecord(
  row: typeof deletionReceipts.$inferSelect
): DeletionReceiptRecord {
  return {
    id: row.id,
    configChatId: row.configChatId,
    status: row.status,
    attempts: row.attempts,
    leaseToken: row.leaseToken,
    leaseUntil: row.leaseUntil
  };
}

export class DrizzleNotificationRepository implements NotificationRepository {
  constructor(private readonly databaseUrl: string) {}

  async enqueue(input: EnqueueNotificationInput): Promise<string | null> {
    const db = createHttpDb(this.databaseUrl);
    const [inserted] = await db
      .insert(configNotifications)
      .values({
        ownerId: input.ownerId,
        chatId: input.chatId,
        idempotencyKey: input.idempotencyKey,
        kind: input.kind,
        targetTelegramMessageId: input.targetTelegramMessageId ?? null,
        payloadJson: input.payloadJson,
        status: "PENDING"
      })
      .onConflictDoNothing()
      .returning({ id: configNotifications.id });
    return inserted?.id ?? null;
  }

  async claimNotificationForSend(
    notificationId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<ConfigNotificationRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .update(configNotifications)
      .set({
        status: "SENDING",
        leaseToken,
        leaseUntil: sql`now() + (${leaseDurationSec} * interval '1 second')`
      })
      .where(
        and(
          eq(configNotifications.id, notificationId),
          inArray(configNotifications.status, ["PENDING", "FAILED_RETRYABLE"]),
          sql`(${configNotifications.leaseUntil} IS NULL OR ${configNotifications.leaseUntil} < now())`,
          sql`(${configNotifications.nextRetryAt} IS NULL OR ${configNotifications.nextRetryAt} <= now())`
        )
      )
      .returning();

    return row ? toNotificationRecord(row) : null;
  }

  async markNotificationSent(
    notificationId: string,
    leaseToken: string,
    telegramMessageId: number
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(configNotifications)
      .set({
        status: "SENT",
        sentTelegramMessageId: telegramMessageId,
        sentAt: new Date(),
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(configNotifications.id, notificationId),
          eq(configNotifications.status, "SENDING"),
          eq(configNotifications.leaseToken, leaseToken)
        )
      )
      .returning({ id: configNotifications.id });

    return updated.length > 0;
  }

  async markNotificationRetryable429(
    notificationId: string,
    leaseToken: string,
    retryAfterSec: number,
    maxAttempts: number,
    description: string
  ): Promise<{ markedPermanent: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [row] = await tx
        .select({ attempts: configNotifications.attempts })
        .from(configNotifications)
        .where(
          and(
            eq(configNotifications.id, notificationId),
            eq(configNotifications.status, "SENDING"),
            eq(configNotifications.leaseToken, leaseToken)
          )
        )
        .for("update");

      if (!row) {
        return { markedPermanent: false };
      }

      const nextAttempts = row.attempts + 1;
      const markedPermanent = nextAttempts >= maxAttempts;
      const nextRetryAt = new Date(Date.now() + (retryAfterSec + 1) * 1000);

      await tx
        .update(configNotifications)
        .set({
          attempts: nextAttempts,
          status: markedPermanent ? "FAILED_PERMANENT" : "FAILED_RETRYABLE",
          nextRetryAt: markedPermanent ? null : nextRetryAt,
          lastError: `429:${description}`.slice(0, 500),
          leaseToken: null,
          leaseUntil: null
        })
        .where(
          and(
            eq(configNotifications.id, notificationId),
            eq(configNotifications.leaseToken, leaseToken)
          )
        );

      return { markedPermanent };
    });
  }

  async markNotificationPermanentFailure(
    notificationId: string,
    leaseToken: string,
    error: string
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(configNotifications)
      .set({
        status: "FAILED_PERMANENT",
        lastError: error.slice(0, 500),
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(configNotifications.id, notificationId),
          eq(configNotifications.status, "SENDING"),
          eq(configNotifications.leaseToken, leaseToken)
        )
      )
      .returning({ id: configNotifications.id });

    return updated.length > 0;
  }

  async markNotificationUncertain(
    notificationId: string,
    leaseToken: string,
    reason: string
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(configNotifications)
      .set({
        status: "DELIVERY_UNKNOWN",
        lastError: reason.slice(0, 500),
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(configNotifications.id, notificationId),
          eq(configNotifications.status, "SENDING"),
          eq(configNotifications.leaseToken, leaseToken)
        )
      )
      .returning({ id: configNotifications.id });

    return updated.length > 0;
  }

  async findPendingNotifications(
    limit: number
  ): Promise<ConfigNotificationRecord[]> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select()
      .from(configNotifications)
      .where(
        and(
          inArray(configNotifications.status, ["PENDING", "FAILED_RETRYABLE"]),
          sql`(${configNotifications.leaseUntil} IS NULL OR ${configNotifications.leaseUntil} < now())`,
          sql`(${configNotifications.nextRetryAt} IS NULL OR ${configNotifications.nextRetryAt} <= now())`
        )
      )
      .orderBy(asc(configNotifications.createdAt))
      .limit(limit);

    return rows.map(toNotificationRecord);
  }

  async markStaleConfirmationNotificationTerminal(
    notificationId: string,
    reason: string
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(configNotifications)
      .set({
        status: "FAILED_PERMANENT",
        lastError: reason.slice(0, 500),
        leaseToken: null,
        leaseUntil: null,
        nextRetryAt: null
      })
      .where(
        and(
          eq(configNotifications.id, notificationId),
          sql`${configNotifications.idempotencyKey} LIKE 'brief_confirm:%'`,
          inArray(configNotifications.status, ["PENDING", "FAILED_RETRYABLE"]),
          sql`(${configNotifications.leaseUntil} IS NULL OR ${configNotifications.leaseUntil} < now())`
        )
      )
      .returning({ id: configNotifications.id });

    return updated.length > 0;
  }

  async recoverExpiredSendingNotifications(): Promise<number> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(configNotifications)
      .set({
        status: "DELIVERY_UNKNOWN",
        lastError: "worker_crash_or_expired_sending_lease",
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(configNotifications.status, "SENDING"),
          sql`${configNotifications.leaseUntil} < now()`
        )
      )
      .returning({ id: configNotifications.id });

    return updated.length;
  }

  async countUncertainNotificationsForOwner(ownerId: string): Promise<number> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select({ id: configNotifications.id })
      .from(configNotifications)
      .where(
        and(
          eq(configNotifications.ownerId, ownerId),
          eq(configNotifications.status, "DELIVERY_UNKNOWN")
        )
      );
    return rows.length;
  }

  async claimDeletionReceiptForSend(
    receiptId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<DeletionReceiptRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .update(deletionReceipts)
      .set({
        status: "SENDING",
        leaseToken,
        leaseUntil: sql`now() + (${leaseDurationSec} * interval '1 second')`
      })
      .where(
        and(
          eq(deletionReceipts.id, receiptId),
          inArray(deletionReceipts.status, ["PENDING", "FAILED_RETRYABLE"]),
          sql`(${deletionReceipts.leaseUntil} IS NULL OR ${deletionReceipts.leaseUntil} < now())`,
          sql`(${deletionReceipts.nextRetryAt} IS NULL OR ${deletionReceipts.nextRetryAt} <= now())`
        )
      )
      .returning();

    return row ? toReceiptRecord(row) : null;
  }

  async markDeletionReceiptSent(
    receiptId: string,
    leaseToken: string,
    telegramMessageId: number
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(deletionReceipts)
      .set({
        status: "SENT",
        sentTelegramMessageId: telegramMessageId,
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(deletionReceipts.id, receiptId),
          eq(deletionReceipts.status, "SENDING"),
          eq(deletionReceipts.leaseToken, leaseToken)
        )
      )
      .returning({ id: deletionReceipts.id });

    return updated.length > 0;
  }

  async markDeletionReceiptRetryable429(
    receiptId: string,
    leaseToken: string,
    retryAfterSec: number,
    maxAttempts: number,
    description: string
  ): Promise<{ markedPermanent: boolean }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [row] = await tx
        .select({ attempts: deletionReceipts.attempts })
        .from(deletionReceipts)
        .where(
          and(
            eq(deletionReceipts.id, receiptId),
            eq(deletionReceipts.status, "SENDING"),
            eq(deletionReceipts.leaseToken, leaseToken)
          )
        )
        .for("update");

      if (!row) {
        return { markedPermanent: false };
      }

      const nextAttempts = row.attempts + 1;
      const markedPermanent = nextAttempts >= maxAttempts;
      const nextRetryAt = new Date(Date.now() + (retryAfterSec + 1) * 1000);

      await tx
        .update(deletionReceipts)
        .set({
          attempts: nextAttempts,
          status: markedPermanent ? "FAILED_PERMANENT" : "FAILED_RETRYABLE",
          nextRetryAt: markedPermanent ? null : nextRetryAt,
          lastError: `429:${description}`.slice(0, 500),
          leaseToken: null,
          leaseUntil: null
        })
        .where(
          and(
            eq(deletionReceipts.id, receiptId),
            eq(deletionReceipts.leaseToken, leaseToken)
          )
        );

      return { markedPermanent };
    });
  }

  async markDeletionReceiptPermanentFailure(
    receiptId: string,
    leaseToken: string,
    error: string
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(deletionReceipts)
      .set({
        status: "FAILED_PERMANENT",
        lastError: error.slice(0, 500),
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(deletionReceipts.id, receiptId),
          eq(deletionReceipts.status, "SENDING"),
          eq(deletionReceipts.leaseToken, leaseToken)
        )
      )
      .returning({ id: deletionReceipts.id });

    return updated.length > 0;
  }

  async markDeletionReceiptUncertain(
    receiptId: string,
    leaseToken: string,
    reason: string
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(deletionReceipts)
      .set({
        status: "DELIVERY_UNKNOWN",
        lastError: reason.slice(0, 500),
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(deletionReceipts.id, receiptId),
          eq(deletionReceipts.status, "SENDING"),
          eq(deletionReceipts.leaseToken, leaseToken)
        )
      )
      .returning({ id: deletionReceipts.id });

    return updated.length > 0;
  }

  async findPendingDeletionReceipts(
    limit: number
  ): Promise<DeletionReceiptRecord[]> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select()
      .from(deletionReceipts)
      .where(
        and(
          inArray(deletionReceipts.status, ["PENDING", "FAILED_RETRYABLE"]),
          sql`(${deletionReceipts.leaseUntil} IS NULL OR ${deletionReceipts.leaseUntil} < now())`,
          sql`(${deletionReceipts.nextRetryAt} IS NULL OR ${deletionReceipts.nextRetryAt} <= now())`
        )
      )
      .orderBy(asc(deletionReceipts.createdAt))
      .limit(limit);

    return rows.map(toReceiptRecord);
  }

  async recoverExpiredSendingReceipts(): Promise<number> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(deletionReceipts)
      .set({
        status: "DELIVERY_UNKNOWN",
        lastError: "worker_crash_or_expired_sending_lease",
        leaseToken: null,
        leaseUntil: null
      })
      .where(
        and(
          eq(deletionReceipts.status, "SENDING"),
          sql`${deletionReceipts.leaseUntil} < now()`
        )
      )
      .returning({ id: deletionReceipts.id });

    return updated.length;
  }

  async purgeExpiredDeletionReceipts(now = new Date()): Promise<number> {
    const db = createHttpDb(this.databaseUrl);
    const deleted = await db
      .delete(deletionReceipts)
      .where(lt(deletionReceipts.expiresAt, now))
      .returning({ id: deletionReceipts.id });

    return deleted.length;
  }
}

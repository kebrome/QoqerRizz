import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  createHttpDb,
  withTransaction,
  type TransactionHandle
} from "../index.js";
import {
  auditLogs,
  businessConnections,
  configNotifications,
  deletedConnections,
  owners,
  pendingConnectionReactivations,
  processedUpdates
} from "../schema.js";
import type { BusinessConnectionStatus } from "../../domain/types.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository,
  EnqueueNotificationInput
} from "../../ports/repositories.js";

function toConnectionRecord(
  row: typeof businessConnections.$inferSelect
): BusinessConnectionRecord {
  return {
    id: row.id,
    ownerId: row.ownerId,
    telegramUserId: row.telegramUserId,
    telegramConnectionId: row.telegramConnectionId,
    userChatId: row.userChatId,
    status: row.status,
    isEnabled: row.isEnabled,
    assistantEnabled: row.assistantEnabled,
    label: row.label,
    rightsJson: row.rightsJson,
    lastConnectionUpdateId: row.lastConnectionUpdateId
  };
}

export async function linkUnownedConnectionsForOwnerTx(
  tx: TransactionHandle,
  input: {
    ownerId: string;
    telegramUserId: number;
    now: Date;
  }
): Promise<void> {
  const unowned = await tx
    .select({
      id: businessConnections.id,
      telegramConnectionId: businessConnections.telegramConnectionId
    })
    .from(businessConnections)
    .where(
      and(
        eq(businessConnections.telegramUserId, input.telegramUserId),
        isNull(businessConnections.ownerId)
      )
    )
    .for("update");

  for (const conn of unowned) {
    const [tombstone] = await tx
      .select({ telegramConnectionId: deletedConnections.telegramConnectionId })
      .from(deletedConnections)
      .where(
        eq(deletedConnections.telegramConnectionId, conn.telegramConnectionId)
      );

    if (tombstone) {
      continue;
    }

    await tx
      .update(businessConnections)
      .set({
        ownerId: input.ownerId,
        updatedAt: input.now
      })
      .where(
        and(
          eq(businessConnections.id, conn.id),
          isNull(businessConnections.ownerId)
        )
      );
  }
}

export class DrizzleBusinessConnectionRepository
  implements BusinessConnectionRepository
{
  constructor(private readonly databaseUrl: string) {}

  async findByTelegramConnectionId(
    telegramConnectionId: string
  ): Promise<BusinessConnectionRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(businessConnections)
      .where(eq(businessConnections.telegramConnectionId, telegramConnectionId));

    return row ? toConnectionRecord(row) : null;
  }

  async listByOwnerId(ownerId: string): Promise<BusinessConnectionRecord[]> {
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select()
      .from(businessConnections)
      .where(eq(businessConnections.ownerId, ownerId))
      .orderBy(asc(businessConnections.connectedAt));

    return rows.map(toConnectionRecord);
  }

  async linkUnownedConnectionsForOwner(ownerId: string): Promise<void> {
    await withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId
        })
        .from(owners)
        .where(eq(owners.id, ownerId));

      if (!owner) {
        return;
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      await linkUnownedConnectionsForOwnerTx(tx, {
        ownerId: owner.id,
        telegramUserId: owner.telegramUserId,
        now: new Date()
      });
    });
  }

  async setAssistantEnabledAtomically(input: {
    updateId: number;
    ownerId: string;
    connectionId: string;
    assistantEnabled: boolean;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    updated: boolean;
    notificationId: string | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { deduplicated: true, updated: false, notificationId: null };
      }

      const updatedRows = await tx
        .update(businessConnections)
        .set({
          assistantEnabled: input.assistantEnabled,
          updatedAt: new Date()
        })
        .where(
          and(
            eq(businessConnections.id, input.connectionId),
            eq(businessConnections.ownerId, input.ownerId)
          )
        )
        .returning({ id: businessConnections.id });

      if (updatedRows.length > 0) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "OWNER",
          action: input.assistantEnabled
            ? "CONNECTION_ASSISTANT_ENABLED"
            : "CONNECTION_ASSISTANT_DISABLED",
          metadataJson: { connectionId: input.connectionId }
        });
      }

      const [notif] = await tx
        .insert(configNotifications)
        .values({
          ownerId: input.ownerId,
          chatId: input.notification.chatId,
          idempotencyKey: input.notification.idempotencyKey,
          kind: input.notification.kind,
          targetTelegramMessageId:
            input.notification.targetTelegramMessageId ?? null,
          payloadJson: input.notification.payloadJson,
          status: "PENDING"
        })
        .onConflictDoNothing()
        .returning({ id: configNotifications.id });

      return {
        deduplicated: false,
        updated: updatedRows.length > 0,
        notificationId: notif?.id ?? null
      };
    });
  }

  async reactivatePendingConnectionAtomically(input: {
    updateId: number;
    ownerId: string;
    telegramConnectionId: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    reactivated: boolean;
    notificationId: string | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { deduplicated: true, reactivated: false, notificationId: null };
      }

      const [pending] = await tx
        .select()
        .from(pendingConnectionReactivations)
        .where(
          and(
            eq(
              pendingConnectionReactivations.telegramConnectionId,
              input.telegramConnectionId
            ),
            eq(pendingConnectionReactivations.ownerId, input.ownerId)
          )
        )
        .for("update");

      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      let reactivated = false;

      if (pending && owner && owner.status === "ACTIVE") {
        await tx
          .delete(deletedConnections)
          .where(
            eq(
              deletedConnections.telegramConnectionId,
              input.telegramConnectionId
            )
          );

        const status: BusinessConnectionStatus = pending.rightsJson.canReply
          ? "ACTIVE"
          : "INSUFFICIENT_PERMISSIONS";

        await tx
          .insert(businessConnections)
          .values({
            ownerId: owner.id,
            telegramUserId: pending.telegramUserId,
            telegramConnectionId: pending.telegramConnectionId,
            userChatId: pending.userChatId,
            status,
            isEnabled: true,
            assistantEnabled: true,
            rightsJson: pending.rightsJson,
            lastConnectionUpdateId: pending.lastUpdateId,
            connectedAt: new Date(),
            updatedAt: new Date()
          })
          .onConflictDoUpdate({
            target: businessConnections.telegramConnectionId,
            set: {
              ownerId: owner.id,
              status,
              isEnabled: true,
              rightsJson: pending.rightsJson,
              lastConnectionUpdateId: pending.lastUpdateId,
              updatedAt: new Date()
            }
          });

        await tx
          .delete(pendingConnectionReactivations)
          .where(eq(pendingConnectionReactivations.id, pending.id));

        await tx.insert(auditLogs).values({
          ownerId: owner.id,
          actor: "OWNER",
          action: "CONNECTION_REACTIVATED",
          metadataJson: {
            telegramConnectionId: pending.telegramConnectionId,
            lastUpdateId: pending.lastUpdateId
          }
        });

        reactivated = true;
      }

      const [notif] = await tx
        .insert(configNotifications)
        .values({
          ownerId: input.ownerId,
          chatId: input.notification.chatId,
          idempotencyKey: input.notification.idempotencyKey,
          kind: input.notification.kind,
          targetTelegramMessageId:
            input.notification.targetTelegramMessageId ?? null,
          payloadJson: input.notification.payloadJson,
          status: "PENDING"
        })
        .onConflictDoNothing()
        .returning({ id: configNotifications.id });

      return {
        deduplicated: false,
        reactivated,
        notificationId: notif?.id ?? null
      };
    });
  }

  async rejectPendingReactivationAtomically(input: {
    updateId: number;
    ownerId: string;
    telegramConnectionId: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    removed: boolean;
    notificationId: string | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { deduplicated: true, removed: false, notificationId: null };
      }

      const deleted = await tx
        .delete(pendingConnectionReactivations)
        .where(
          and(
            eq(
              pendingConnectionReactivations.telegramConnectionId,
              input.telegramConnectionId
            ),
            eq(pendingConnectionReactivations.ownerId, input.ownerId)
          )
        )
        .returning({ id: pendingConnectionReactivations.id });

      if (deleted.length > 0) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "OWNER",
          action: "CONNECTION_REACTIVATION_REJECTED",
          metadataJson: {
            telegramConnectionId: input.telegramConnectionId
          }
        });
      }

      const [notif] = await tx
        .insert(configNotifications)
        .values({
          ownerId: input.ownerId,
          chatId: input.notification.chatId,
          idempotencyKey: input.notification.idempotencyKey,
          kind: input.notification.kind,
          targetTelegramMessageId:
            input.notification.targetTelegramMessageId ?? null,
          payloadJson: input.notification.payloadJson,
          status: "PENDING"
        })
        .onConflictDoNothing()
        .returning({ id: configNotifications.id });

      return {
        deduplicated: false,
        removed: deleted.length > 0,
        notificationId: notif?.id ?? null
      };
    });
  }

  async acquireReplayLease(
    connectionId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const updated = await db
      .update(businessConnections)
      .set({
        replayLeaseToken: leaseToken,
        replayLeaseUntil: sql`now() + (${leaseDurationSec} * interval '1 second')`
      })
      .where(
        and(
          eq(businessConnections.id, connectionId),
          sql`${businessConnections.ownerId} IS NOT NULL`,
          sql`(${businessConnections.replayLeaseUntil} IS NULL OR ${businessConnections.replayLeaseUntil} < now())`
        )
      )
      .returning({ id: businessConnections.id });

    return updated.length > 0;
  }

  async releaseReplayLease(
    connectionId: string,
    leaseToken: string
  ): Promise<void> {
    const db = createHttpDb(this.databaseUrl);
    await db
      .update(businessConnections)
      .set({
        replayLeaseToken: null,
        replayLeaseUntil: null
      })
      .where(
        and(
          eq(businessConnections.id, connectionId),
          eq(businessConnections.replayLeaseToken, leaseToken)
        )
      );
  }
}

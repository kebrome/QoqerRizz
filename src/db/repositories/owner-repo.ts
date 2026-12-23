import { and, eq, inArray, or, sql } from "drizzle-orm";
import { createHttpDb, withTransaction } from "../index.js";
import { linkUnownedConnectionsForOwnerTx } from "./connection-repo.js";
import {
  auditLogs,
  businessConnections,
  configNotifications,
  deletedAccounts,
  deletedConnections,
  deletionReceipts,
  outboxEvents,
  owners,
  pendingBusinessMessages,
  processedUpdates
} from "../schema.js";
import type { BusinessConnectionStatus } from "../../domain/types.js";
import type {
  EnqueueNotificationInput,
  OwnerRecord,
  OwnerRepository
} from "../../ports/repositories.js";

function toOwnerRecord(row: typeof owners.$inferSelect): OwnerRecord {
  return {
    id: row.id,
    telegramUserId: row.telegramUserId,
    username: row.username,
    displayName: row.displayName,
    configChatId: row.configChatId,
    status: row.status,
    onboardingStep: row.onboardingStep,
    interactionStateJson: row.interactionStateJson,
    replyMode: row.replyMode,
    defaultNewContactTone: row.defaultNewContactTone,
    burstWindowSec: row.burstWindowSec,
    maxWaitSec: row.maxWaitSec,
    autoPauseOnOwnerReplyMin: row.autoPauseOnOwnerReplyMin,
    urgentKeywords: row.urgentKeywords,
    consentVersion: row.consentVersion,
    consentedAt: row.consentedAt
  };
}

export class DrizzleOwnerRepository implements OwnerRepository {
  constructor(private readonly databaseUrl: string) {}

  async findById(ownerId: string): Promise<OwnerRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db.select().from(owners).where(eq(owners.id, ownerId));
    return row ? toOwnerRecord(row) : null;
  }

  async findByTelegramUserId(
    telegramUserId: number
  ): Promise<OwnerRecord | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select()
      .from(owners)
      .where(eq(owners.telegramUserId, telegramUserId));
    return row ? toOwnerRecord(row) : null;
  }

  async isDeletedAccount(telegramUserId: number): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select({ telegramUserId: deletedAccounts.telegramUserId })
      .from(deletedAccounts)
      .where(eq(deletedAccounts.telegramUserId, telegramUserId));
    return row !== undefined;
  }

  async upsertOnStartAtomically(input: {
    updateId: number;
    telegramUserId: number;
    chatId: number;
    username: string | null;
    displayName: string | null;
    buildNotification: (
      owner: OwnerRecord
    ) => Omit<EnqueueNotificationInput, "ownerId" | "chatId">;
  }): Promise<{
    deduplicated: boolean;
    deletedTombstone: boolean;
    owner: OwnerRecord | null;
    notificationId: string | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${input.telegramUserId}`}, 0))`
      );

      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          deletedTombstone: false,
          owner: null,
          notificationId: null
        };
      }

      const [tombstone] = await tx
        .select()
        .from(deletedAccounts)
        .where(eq(deletedAccounts.telegramUserId, input.telegramUserId));

      if (tombstone) {
        return {
          deduplicated: false,
          deletedTombstone: true,
          owner: null,
          notificationId: null
        };
      }

      // Repeated /start updates ONLY profile metadata & configChatId; never resets status/consent/settings
      const [ownerRow] = await tx
        .insert(owners)
        .values({
          telegramUserId: input.telegramUserId,
          configChatId: input.chatId,
          username: input.username,
          displayName: input.displayName,
          status: "ONBOARDING",
          onboardingStep: "CONSENT_PENDING",
          replyMode: "APPROVAL"
        })
        .onConflictDoUpdate({
          target: owners.telegramUserId,
          set: {
            configChatId: input.chatId,
            username: input.username,
            displayName: input.displayName,
            updatedAt: new Date()
          }
        })
        .returning();

      const owner = toOwnerRecord(ownerRow!);
      const notification = input.buildNotification(owner);

      const [notif] = await tx
        .insert(configNotifications)
        .values({
          ownerId: owner.id,
          chatId: input.chatId,
          idempotencyKey: notification.idempotencyKey,
          kind: notification.kind,
          targetTelegramMessageId: notification.targetTelegramMessageId ?? null,
          payloadJson: notification.payloadJson,
          status: "PENDING"
        })
        .onConflictDoNothing()
        .returning({ id: configNotifications.id });

      return {
        deduplicated: false,
        deletedTombstone: false,
        owner,
        notificationId: notif?.id ?? null
      };
    });
  }

  async reregisterDeletedOwnerAtomically(input: {
    updateId: number;
    telegramUserId: number;
    chatId: number;
    username: string | null;
    displayName: string | null;
    consentVersion: string;
    notification: Omit<EnqueueNotificationInput, "ownerId" | "chatId">;
  }): Promise<{
    deduplicated: boolean;
    owner: OwnerRecord | null;
    notificationId: string | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { deduplicated: true, owner: null, notificationId: null };
      }

      await tx
        .delete(deletedAccounts)
        .where(eq(deletedAccounts.telegramUserId, input.telegramUserId));

      const now = new Date();
      const [ownerRow] = await tx
        .insert(owners)
        .values({
          telegramUserId: input.telegramUserId,
          configChatId: input.chatId,
          username: input.username,
          displayName: input.displayName,
          status: "ONBOARDING",
          onboardingStep: "TONE_SETUP",
          replyMode: "APPROVAL",
          consentVersion: input.consentVersion,
          consentedAt: now
        })
        .onConflictDoUpdate({
          target: owners.telegramUserId,
          set: {
            configChatId: input.chatId,
            username: input.username,
            displayName: input.displayName,
            updatedAt: now
          }
        })
        .returning();

      const owner = toOwnerRecord(ownerRow!);

      await tx.insert(auditLogs).values({
        ownerId: owner.id,
        actor: "OWNER",
        action: "OWNER_REREGISTERED_WITH_CONSENT",
        metadataJson: { consentVersion: input.consentVersion }
      });

      const [notif] = await tx
        .insert(configNotifications)
        .values({
          ownerId: owner.id,
          chatId: input.chatId,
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
        owner,
        notificationId: notif?.id ?? null
      };
    });
  }

  async completeConsentAndAdvanceAtomically(input: {
    updateId: number;
    ownerId: string;
    consentVersion: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{ deduplicated: boolean; notificationId: string | null }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return { deduplicated: true, notificationId: null };
      }

      const now = new Date();
      const updated = await tx
        .update(owners)
        .set({
          onboardingStep: "TONE_SETUP",
          consentVersion: input.consentVersion,
          consentedAt: now,
          updatedAt: now
        })
        .where(
          and(
            eq(owners.id, input.ownerId),
            eq(owners.onboardingStep, "CONSENT_PENDING")
          )
        )
        .returning({ id: owners.id });

      if (updated.length > 0) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "OWNER",
          action: "OWNER_CONSENT_ACCEPTED",
          metadataJson: { consentVersion: input.consentVersion }
        });
      }

      let notificationId: string | null = null;
      if (input.notification) {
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
        notificationId = notif?.id ?? null;
      }

      return { deduplicated: false, notificationId };
    });
  }

  async completeOnboardingAndLinkAtomically(input: {
    updateId: number;
    ownerId: string;
    defaultNewContactTone?: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    linkedConnectionIds: string[];
    notificationId: string | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          linkedConnectionIds: [],
          notificationId: null
        };
      }

      const now = new Date();
      const [ownerRow] = await tx
        .update(owners)
        .set({
          status: "ACTIVE",
          onboardingStep: "COMPLETED",
          interactionStateJson: {
            connectionWalkthroughStep: 1,
            connectionWalkthroughVersion: 2
          },
          ...(input.defaultNewContactTone
            ? { defaultNewContactTone: input.defaultNewContactTone }
            : {}),
          updatedAt: now
        })
        .where(eq(owners.id, input.ownerId))
        .returning();

      if (!ownerRow) {
        return {
          deduplicated: false,
          linkedConnectionIds: [],
          notificationId: null
        };
      }

      // Link any non-tombstoned connections belonging to this verified Telegram user ID
      const candidateConns = await tx
        .select()
        .from(businessConnections)
        .where(eq(businessConnections.telegramUserId, ownerRow.telegramUserId))
        .for("update");

      const linkedConnectionIds: string[] = [];

      for (const conn of candidateConns) {
        const [tombstone] = await tx
          .select()
          .from(deletedConnections)
          .where(
            eq(deletedConnections.telegramConnectionId, conn.telegramConnectionId)
          );

        if (tombstone) {
          continue;
        }

        const nextStatus: BusinessConnectionStatus = !conn.isEnabled
          ? "DISABLED"
          : !conn.rightsJson.canReply
            ? "INSUFFICIENT_PERMISSIONS"
            : "ACTIVE";

        await tx
          .update(businessConnections)
          .set({
            ownerId: ownerRow.id,
            status: nextStatus,
            updatedAt: now
          })
          .where(eq(businessConnections.id, conn.id));

        linkedConnectionIds.push(conn.telegramConnectionId);
      }

      await tx.insert(auditLogs).values({
        ownerId: ownerRow.id,
        actor: "OWNER",
        action: "OWNER_ONBOARDING_COMPLETED",
        metadataJson: { linkedConnectionIds }
      });

      const [notif] = await tx
        .insert(configNotifications)
        .values({
          ownerId: ownerRow.id,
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
        linkedConnectionIds,
        notificationId: notif?.id ?? null
      };
    });
  }

  async upsertAndConsentFromMiniAppAtomically(input: {
    telegramUserId: number;
    username: string | null;
    displayName: string | null;
    consentVersion: string;
  }): Promise<
    | { outcome: "DELETED" | "INELIGIBLE" }
    | { outcome: "CONSENTED"; owner: OwnerRecord; alreadyConsented: boolean }
  > {
    return withTransaction(this.databaseUrl, async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${input.telegramUserId}`}, 0))`
      );

      const [tombstone] = await tx
        .select({ telegramUserId: deletedAccounts.telegramUserId })
        .from(deletedAccounts)
        .where(eq(deletedAccounts.telegramUserId, input.telegramUserId));

      if (tombstone) {
        return { outcome: "DELETED" };
      }

      const [existing] = await tx
        .select()
        .from(owners)
        .where(eq(owners.telegramUserId, input.telegramUserId))
        .for("update");

      if (
        existing &&
        (existing.status === "DELETED" || existing.status === "PAUSED")
      ) {
        return { outcome: "INELIGIBLE" };
      }

      const now = new Date();

      if (!existing) {
        const [inserted] = await tx
          .insert(owners)
          .values({
            telegramUserId: input.telegramUserId,
            configChatId: null,
            username: input.username,
            displayName: input.displayName,
            status: "ONBOARDING",
            onboardingStep: "TONE_SETUP",
            replyMode: "APPROVAL",
            consentVersion: input.consentVersion,
            consentedAt: now,
            updatedAt: now
          })
          .returning();

        await tx.insert(auditLogs).values({
          ownerId: inserted!.id,
          actor: "OWNER",
          action: "OWNER_CONSENT_ACCEPTED",
          metadataJson: {
            consentVersion: input.consentVersion,
            source: "miniapp"
          }
        });

        await linkUnownedConnectionsForOwnerTx(tx, {
          ownerId: inserted!.id,
          telegramUserId: input.telegramUserId,
          now
        });

        return {
          outcome: "CONSENTED",
          owner: toOwnerRecord(inserted!),
          alreadyConsented: false
        };
      }

      if (
        existing.consentedAt !== null &&
        existing.onboardingStep !== "CONSENT_PENDING"
      ) {
        await linkUnownedConnectionsForOwnerTx(tx, {
          ownerId: existing.id,
          telegramUserId: input.telegramUserId,
          now
        });

        return {
          outcome: "CONSENTED",
          owner: toOwnerRecord(existing),
          alreadyConsented: true
        };
      }

      const [updated] = await tx
        .update(owners)
        .set({
          username: input.username ?? existing.username,
          displayName: input.displayName ?? existing.displayName,
          onboardingStep: "TONE_SETUP",
          consentVersion: input.consentVersion,
          consentedAt: now,
          updatedAt: now
        })
        .where(eq(owners.id, existing.id))
        .returning();

      await tx.insert(auditLogs).values({
        ownerId: existing.id,
        actor: "OWNER",
        action: "OWNER_CONSENT_ACCEPTED",
        metadataJson: {
          consentVersion: input.consentVersion,
          source: "miniapp"
        }
      });

      await linkUnownedConnectionsForOwnerTx(tx, {
        ownerId: existing.id,
        telegramUserId: input.telegramUserId,
        now
      });

      return {
        outcome: "CONSENTED",
        owner: toOwnerRecord(updated!),
        alreadyConsented: false
      };
    });
  }

  async completeMiniAppOnboardingAndLinkAtomically(input: {
    ownerId: string;
  }): Promise<
    | { outcome: "NOT_FOUND" | "INELIGIBLE" | "CONSENT_REQUIRED" | "NOT_CONNECTED" }
    | { outcome: "COMPLETED"; owner: OwnerRecord; linkedConnectionIds: string[] }
  > {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [ownerLookup] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!ownerLookup) {
        return { outcome: "NOT_FOUND" };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );

      const [tombstone] = await tx
        .select({ telegramUserId: deletedAccounts.telegramUserId })
        .from(deletedAccounts)
        .where(eq(deletedAccounts.telegramUserId, ownerLookup.telegramUserId));

      if (tombstone) {
        return { outcome: "INELIGIBLE" };
      }

      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.id, input.ownerId))
        .for("update");

      if (!owner) {
        return { outcome: "NOT_FOUND" };
      }
      if (owner.status === "DELETED" || owner.status === "PAUSED") {
        return { outcome: "INELIGIBLE" };
      }
      if (
        owner.consentedAt === null ||
        owner.onboardingStep === "CONSENT_PENDING"
      ) {
        return { outcome: "CONSENT_REQUIRED" };
      }

      const candidateConns = await tx
        .select()
        .from(businessConnections)
        .where(eq(businessConnections.telegramUserId, owner.telegramUserId))
        .for("update");

      const now = new Date();
      const linkedConnectionIds: string[] = [];
      let hasReadyConnection = false;

      for (const conn of candidateConns) {
        const [connTombstone] = await tx
          .select({ telegramConnectionId: deletedConnections.telegramConnectionId })
          .from(deletedConnections)
          .where(
            eq(deletedConnections.telegramConnectionId, conn.telegramConnectionId)
          );

        if (connTombstone) {
          continue;
        }

        const nextStatus: BusinessConnectionStatus = !conn.isEnabled
          ? "DISABLED"
          : !conn.rightsJson.canReply
            ? "INSUFFICIENT_PERMISSIONS"
            : "ACTIVE";

        await tx
          .update(businessConnections)
          .set({
            ownerId: owner.id,
            status: nextStatus,
            updatedAt: now
          })
          .where(eq(businessConnections.id, conn.id));

        linkedConnectionIds.push(conn.telegramConnectionId);
        if (
          nextStatus === "ACTIVE" &&
          conn.isEnabled &&
          conn.assistantEnabled &&
          conn.rightsJson.canReply
        ) {
          hasReadyConnection = true;
        }
      }

      if (!hasReadyConnection) {
        return { outcome: "NOT_CONNECTED" };
      }

      const [updatedOwner] = await tx
        .update(owners)
        .set({
          status: "ACTIVE",
          onboardingStep: "COMPLETED",
          updatedAt: now
        })
        .where(eq(owners.id, owner.id))
        .returning();

      if (owner.status !== "ACTIVE" || owner.onboardingStep !== "COMPLETED") {
        await tx.insert(auditLogs).values({
          ownerId: owner.id,
          actor: "OWNER",
          action: "OWNER_ONBOARDING_COMPLETED",
          metadataJson: { linkedConnectionIds, source: "miniapp" }
        });
      }

      return {
        outcome: "COMPLETED",
        owner: toOwnerRecord(updatedOwner!),
        linkedConnectionIds
      };
    });
  }

  async updateSettingsAtomically(input: {
    updateId?: number;
    ownerId: string;
    patch: Partial<{
      status: "ONBOARDING" | "ACTIVE" | "PAUSED" | "DELETED";
      replyMode: "AUTO" | "APPROVAL";
      defaultNewContactTone: string;
      burstWindowSec: number;
      maxWaitSec: number;
      autoPauseOnOwnerReplyMin: number;
      urgentKeywords: string[];
      interactionStateJson: OwnerRecord["interactionStateJson"];
    }>;
    auditAction?: string;
    notification?: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{ deduplicated: boolean; notificationId: string | null }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      if (input.updateId !== undefined) {
        const deduped = await tx
          .insert(processedUpdates)
          .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
          .onConflictDoNothing()
          .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

        if (deduped.length === 0) {
          return { deduplicated: true, notificationId: null };
        }
      }

      if (Object.keys(input.patch).length > 0) {
        await tx
          .select({ id: owners.id })
          .from(owners)
          .where(eq(owners.id, input.ownerId))
          .for("update");

        await tx
          .update(owners)
          .set({
            ...input.patch,
            updatedAt: new Date()
          })
          .where(eq(owners.id, input.ownerId));
      }

      if (input.auditAction) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "OWNER",
          action: input.auditAction,
          metadataJson: input.patch as Record<string, unknown>
        });
      }

      let notificationId: string | null = null;
      if (input.notification) {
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
        notificationId = notif?.id ?? null;
      }

      return { deduplicated: false, notificationId };
    });
  }

  async deleteOwnerDataAtomically(input: {
    updateId: number;
    ownerId: string;
  }): Promise<{
    deduplicated: boolean;
    deleted: boolean;
    receiptId: string | null;
    configChatId: number | null;
  }> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const deduped = await tx
        .insert(processedUpdates)
        .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
        .onConflictDoNothing()
        .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

      if (deduped.length === 0) {
        return {
          deduplicated: true,
          deleted: false,
          receiptId: null,
          configChatId: null
        };
      }

      const [ownerLookup] = await tx
        .select({ telegramUserId: owners.telegramUserId })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!ownerLookup) {
        return {
          deduplicated: false,
          deleted: false,
          receiptId: null,
          configChatId: null
        };
      }

      // Acquire owner-level advisory lock before checking/mutating tombstones or connections
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );

      const [ownerRow] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId,
          configChatId: owners.configChatId
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId))
        .for("update");

      if (!ownerRow) {
        return {
          deduplicated: false,
          deleted: false,
          receiptId: null,
          configChatId: null
        };
      }

      const conns = await tx
        .select({
          id: businessConnections.id,
          telegramConnectionId: businessConnections.telegramConnectionId,
          lastConnectionUpdateId: businessConnections.lastConnectionUpdateId
        })
        .from(businessConnections)
        .where(
          or(
            eq(businessConnections.ownerId, ownerRow.id),
            eq(businessConnections.telegramUserId, ownerRow.telegramUserId)
          )
        );

      const connUuids = conns.map((c) => c.id);
      const tgConnIds = conns.map((c) => c.telegramConnectionId).sort();

      // Canonical lock order: owner_tg (already held) -> biz_conn (sorted)
      for (const tgConnId of tgConnIds) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${tgConnId}`}, 0))`
        );
      }

      // 1. Record minimal tombstones (zero message/content PII)
      await tx
        .insert(deletedAccounts)
        .values({
          telegramUserId: ownerRow.telegramUserId,
          deletedAt: new Date()
        })
        .onConflictDoUpdate({
          target: deletedAccounts.telegramUserId,
          set: { deletedAt: new Date() }
        });

      for (const c of conns) {
        await tx
          .insert(deletedConnections)
          .values({
            telegramConnectionId: c.telegramConnectionId,
            lastSeenUpdateId: c.lastConnectionUpdateId,
            deletedAt: new Date()
          })
          .onConflictDoUpdate({
            target: deletedConnections.telegramConnectionId,
            set: {
              lastSeenUpdateId: sql`GREATEST(${deletedConnections.lastSeenUpdateId}, ${c.lastConnectionUpdateId})`,
              deletedAt: new Date()
            }
          });
      }

      // 2. Delete unlinked pending_business_messages by external telegram_connection_id ONLY
      if (tgConnIds.length > 0) {
        await tx
          .delete(pendingBusinessMessages)
          .where(
            inArray(pendingBusinessMessages.telegramConnectionId, tgConnIds)
          );
      }

      // 3. Delete outbox_events (including owner_id IS NULL rows) before owners cascade
      if (connUuids.length > 0) {
        await tx
          .delete(outboxEvents)
          .where(
            or(
              eq(outboxEvents.ownerId, ownerRow.id),
              inArray(outboxEvents.businessConnectionId, connUuids)
            )
          );
      } else {
        await tx
          .delete(outboxEvents)
          .where(eq(outboxEvents.ownerId, ownerRow.id));
      }

      // 4. Cascade delete owner & all remaining tenant tables
      await tx.delete(owners).where(eq(owners.id, ownerRow.id));

      // 5. Create durable deletion_receipt surviving the owner cascade
      let receiptId: string | null = null;
      if (ownerRow.configChatId !== null) {
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const [receipt] = await tx
          .insert(deletionReceipts)
          .values({
            configChatId: ownerRow.configChatId,
            status: "PENDING",
            expiresAt
          })
          .returning({ id: deletionReceipts.id });
        receiptId = receipt!.id;
      }

      return {
        deduplicated: false,
        deleted: true,
        receiptId,
        configChatId: ownerRow.configChatId
      };
    });
  }
}

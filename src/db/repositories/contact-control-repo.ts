import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { createHttpDb, withTransaction } from "../index.js";
import {
  auditLogs,
  businessConnections,
  configNotifications,
  contacts,
  conversationBriefs,
  conversationBursts,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../schema.js";
import { formatRecipientLabel } from "./brief-repo.js";
import type {
  ContactControlRepository,
  ContactControlResult,
  ContactSummaryRecord,
  MiniAppActiveBriefSummary,
  MiniAppContactOverview
} from "../../ports/repositories.js";

const DEFAULT_CONTACTS_LIST_LIMIT = 10;

export class DrizzleContactControlRepository implements ContactControlRepository {
  constructor(private readonly databaseUrl: string) {}

  async listContactsForOwner(
    ownerId: string,
    limit = DEFAULT_CONTACTS_LIST_LIMIT
  ): Promise<ContactSummaryRecord[]> {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 25);
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select({
        id: contacts.id,
        displayName: contacts.displayName,
        username: contacts.username,
        isPaused: contacts.isPaused,
        updatedAt: contacts.updatedAt
      })
      .from(contacts)
      .where(eq(contacts.ownerId, ownerId))
      .orderBy(desc(contacts.updatedAt))
      .limit(safeLimit);

    return rows;
  }

  async listContactOverviewsForOwner(
    ownerId: string,
    limit = DEFAULT_CONTACTS_LIST_LIMIT
  ): Promise<MiniAppContactOverview[]> {
    const rows = await this.listContactsForOwner(ownerId, limit);
    return this.attachOverviewsForOwner(ownerId, rows);
  }

  async getContactOverviewForOwner(
    ownerId: string,
    contactId: string
  ): Promise<MiniAppContactOverview | null> {
    const db = createHttpDb(this.databaseUrl);
    const [row] = await db
      .select({
        id: contacts.id,
        displayName: contacts.displayName,
        username: contacts.username,
        isPaused: contacts.isPaused,
        updatedAt: contacts.updatedAt
      })
      .from(contacts)
      .where(and(eq(contacts.ownerId, ownerId), eq(contacts.id, contactId)))
      .limit(1);

    if (!row) {
      return null;
    }

    const [overview] = await this.attachOverviewsForOwner(ownerId, [row]);
    return overview ?? null;
  }

  private async attachOverviewsForOwner(
    ownerId: string,
    rows: ContactSummaryRecord[]
  ): Promise<MiniAppContactOverview[]> {
    if (rows.length === 0) {
      return [];
    }

    const contactIds = rows.map((row) => row.id);
    const now = new Date();
    const db = createHttpDb(this.databaseUrl);

    const [briefRows, draftRows] = await Promise.all([
      db
        .select({
          id: conversationBriefs.id,
          contactId: conversationBriefs.contactId,
          goal: conversationBriefs.goal,
          desiredStyle: conversationBriefs.desiredStyle,
          backgroundContext: conversationBriefs.backgroundContext,
          boundaries: conversationBriefs.boundaries,
          expiresAt: conversationBriefs.expiresAt
        })
        .from(conversationBriefs)
        .where(
          and(
            eq(conversationBriefs.ownerId, ownerId),
            inArray(conversationBriefs.contactId, contactIds),
            eq(conversationBriefs.status, "ACTIVE"),
            gt(conversationBriefs.expiresAt, now)
          )
        )
        .orderBy(desc(conversationBriefs.updatedAt)),
      db
        .select({
          contactId: replyDrafts.contactId
        })
        .from(replyDrafts)
        .where(
          and(
            eq(replyDrafts.ownerId, ownerId),
            inArray(replyDrafts.contactId, contactIds),
            eq(replyDrafts.status, "PENDING_APPROVAL")
          )
        )
    ]);

    const briefByContact = new Map<string, MiniAppActiveBriefSummary>();
    for (const brief of briefRows) {
      if (brief.contactId && !briefByContact.has(brief.contactId)) {
        briefByContact.set(brief.contactId, {
          id: brief.id,
          goal: brief.goal,
          desiredStyle: brief.desiredStyle,
          backgroundContext: brief.backgroundContext,
          boundaries: brief.boundaries,
          expiresAt: brief.expiresAt
        });
      }
    }

    const pendingCounts = new Map<string, number>();
    for (const draft of draftRows) {
      pendingCounts.set(
        draft.contactId,
        (pendingCounts.get(draft.contactId) ?? 0) + 1
      );
    }

    return rows.map((row) => ({
      id: row.id,
      label: formatRecipientLabel({
        displayName: row.displayName,
        username: row.username
      }),
      displayName: row.displayName,
      username: row.username,
      isPaused: row.isPaused,
      updatedAt: row.updatedAt,
      activeBrief: briefByContact.get(row.id) ?? null,
      pendingDraftCount: pendingCounts.get(row.id) ?? 0
    }));
  }

  async setContactManualTakeoverAtomically(input: {
    updateId?: number;
    ownerId: string;
    contactId: string;
    chatId?: number;
  }): Promise<ContactControlResult> {
    return this.transitionContactControlAtomically("TAKEOVER", input);
  }

  async resumeContactAiAtomically(input: {
    updateId?: number;
    ownerId: string;
    contactId: string;
    chatId?: number;
  }): Promise<ContactControlResult> {
    return this.transitionContactControlAtomically("RESUME", input);
  }

  private async transitionContactControlAtomically(
    mode: "TAKEOVER" | "RESUME",
    input: {
      updateId?: number;
      ownerId: string;
      contactId: string;
      chatId?: number;
    }
  ): Promise<ContactControlResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [owner] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!owner) {
        return {
          outcome: "NOT_FOUND",
          contactId: input.contactId,
          isPaused: false,
          outboxEventIds: [],
          notificationId: null
        };
      }

      // Canonical lock order: 1) owner_tg -> 2) biz_conn (deterministic order) -> 3) contact/burst rows
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${owner.telegramUserId}`}, 0))`
      );

      if (input.updateId !== undefined) {
        const deduped = await tx
          .insert(processedUpdates)
          .values({ botType: "CONFIG", telegramUpdateId: input.updateId })
          .onConflictDoNothing()
          .returning({ telegramUpdateId: processedUpdates.telegramUpdateId });

        if (deduped.length === 0) {
          return { outcome: "DEDUPLICATED" };
        }
      }

      const conns = await tx
        .select({
          id: businessConnections.id,
          telegramConnectionId: businessConnections.telegramConnectionId
        })
        .from(businessConnections)
        .where(eq(businessConnections.ownerId, input.ownerId))
        .orderBy(asc(businessConnections.telegramConnectionId));

      for (const conn of conns) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${conn.telegramConnectionId}`}, 0))`
        );
      }

      const [contact] = await tx
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        )
        .for("update");

      if (!contact) {
        let notificationId: string | null = null;
        if (input.chatId !== undefined && input.updateId !== undefined) {
          const [notif] = await tx
            .insert(configNotifications)
            .values({
              ownerId: input.ownerId,
              chatId: input.chatId,
              idempotencyKey: `cfg:${input.updateId}:CONTACT_NOT_FOUND`,
              kind: "SEND_MESSAGE",
              payloadJson: { text: "Contact not found for your account." },
              status: "PENDING"
            })
            .onConflictDoNothing()
            .returning({ id: configNotifications.id });
          notificationId = notif?.id ?? null;
        }

        return {
          outcome: "NOT_FOUND",
          contactId: input.contactId,
          isPaused: false,
          outboxEventIds: [],
          notificationId
        };
      }

      const now = new Date();
      const targetPaused = mode === "TAKEOVER";

      await tx
        .update(contacts)
        .set({
          isPaused: targetPaused,
          pausedUntil: null,
          updatedAt: now
        })
        .where(
          and(
            eq(contacts.id, contact.id),
            eq(contacts.ownerId, input.ownerId)
          )
        );

      const bursts = await tx
        .select()
        .from(conversationBursts)
        .where(
          and(
            eq(conversationBursts.ownerId, input.ownerId),
            eq(conversationBursts.contactId, contact.id)
          )
        )
        .orderBy(asc(conversationBursts.businessConnectionId))
        .for("update");

      const validConnIds = new Set(conns.map((c) => c.id));
      const outboxEventIds: string[] = [];
      const nextBurstStatus = mode === "TAKEOVER" ? "CANCELLED_BY_OWNER" : "IDLE";

      for (const burst of bursts) {
        const [updatedBurst] = await tx
          .update(conversationBursts)
          .set({
            status: nextBurstStatus,
            generation: sql`${conversationBursts.generation} + 1`,
            isUrgent: false,
            burstStartedAt: null,
            scheduledReplyAt: null,
            maxWaitAt: null,
            processingLeaseUntil: null,
            processingLeaseToken: null,
            updatedAt: now
          })
          .where(eq(conversationBursts.id, burst.id))
          .returning({ generation: conversationBursts.generation });

        if (
          mode === "TAKEOVER" &&
          validConnIds.has(burst.businessConnectionId)
        ) {
          const [outbox] = await tx
            .insert(outboxEvents)
            .values({
              ownerId: input.ownerId,
              contactId: contact.id,
              businessConnectionId: burst.businessConnectionId,
              eventType: "OWNER_MANUAL",
              payloadJson: {
                businessConnectionId: burst.businessConnectionId,
                generation: updatedBurst!.generation,
                cancelledAtMs: now.getTime(),
                source: "config_bot_takeover"
              },
              status: "PENDING"
            })
            .returning({ id: outboxEvents.id });

          if (outbox) {
            outboxEventIds.push(outbox.id);
          }
        }
      }

      const staleReason =
        mode === "TAKEOVER" ? "manual_takeover" : "manual_takeover_resumed";

      // Cancel pending/ready drafts (never touch DELIVERY_UNKNOWN)
      await tx
        .update(replyDrafts)
        .set({
          status: "CANCELLED_STALE",
          staleReason,
          updatedAt: now
        })
        .where(
          and(
            eq(replyDrafts.ownerId, input.ownerId),
            eq(replyDrafts.contactId, contact.id),
            inArray(replyDrafts.status, ["PENDING_APPROVAL", "READY_TO_SEND"])
          )
        );

      // Cancel unleased CONTACT_MSG and SEND_DRAFT outbox events (never break active leases)
      await tx
        .update(outboxEvents)
        .set({
          status: "CANCELLED",
          lastError: staleReason,
          leaseToken: null,
          leaseUntil: null
        })
        .where(
          and(
            eq(outboxEvents.ownerId, input.ownerId),
            eq(outboxEvents.contactId, contact.id),
            inArray(outboxEvents.eventType, ["CONTACT_MSG", "SEND_DRAFT"]),
            inArray(outboxEvents.status, ["PENDING", "WAITING_RETRY"]),
            sql`(${outboxEvents.leaseUntil} IS NULL OR ${outboxEvents.leaseUntil} < now())`
          )
        );

      await tx.insert(auditLogs).values({
        ownerId: input.ownerId,
        actor: "OWNER",
        action:
          mode === "TAKEOVER"
            ? "CONTACT_MANUAL_TAKEOVER_ACTIVATED"
            : "CONTACT_AI_RESUMED",
        metadataJson: {
          contactId: contact.id,
          burstsUpdated: bursts.length,
          outboxCancelEventsEmitted: outboxEventIds.length,
          source: "CONFIG_BOT"
        }
      });

      let notificationId: string | null = null;
      if (input.chatId !== undefined && input.updateId !== undefined) {
        const label = formatRecipientLabel({
          displayName: contact.displayName,
          username: contact.username
        });
        const text =
          mode === "TAKEOVER"
            ? `Manual Takeover active for ${label}. QoqerRizz will stay silent in this chat until you resume AI.`
            : `AI Active for ${label}. QoqerRizz will handle new incoming messages in this chat.`;

        const [notif] = await tx
          .insert(configNotifications)
          .values({
            ownerId: input.ownerId,
            chatId: input.chatId,
            idempotencyKey: `cfg:${input.updateId}:CONTACT_${mode}`,
            kind: "SEND_MESSAGE",
            payloadJson: { text },
            status: "PENDING"
          })
          .onConflictDoNothing()
          .returning({ id: configNotifications.id });
        notificationId = notif?.id ?? null;
      }

      return {
        outcome: "UPDATED",
        contactId: contact.id,
        isPaused: targetPaused,
        outboxEventIds,
        notificationId
      };
    });
  }
}

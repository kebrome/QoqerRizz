import {
  isBoundaryAssessmentAutoSendAllowed,
  isConversationalMoveAutoSendAllowed,
  isOneTimeNoContactAck
} from "../../ports/ai-provider.js";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { escapeHtml } from "../../telegram/html.js";
import { createHttpDb, withTransaction, type HttpDb, type TransactionHandle } from "../index.js";
import {
  auditLogs,
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBursts,
  messages,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../schema.js";
import type {
  CommitBurstDraftResult,
  DraftDecisionResult,
  DraftGenerationRepository,
  LearningSignalRepository
} from "../../ports/repositories.js";

const TWENTY_FOUR_HOURS_MINUS_60S_MS = (24 * 60 * 60 - 60) * 1000;

async function sampleDbClockMs(tx: TransactionHandle): Promise<number> {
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
  return dbNowMs;
}

export async function insertSendDraftOutboxOrVerifyTx(
  tx: TransactionHandle,
  params: {
    ownerId: string;
    contactId: string;
    businessConnectionId: string;
    replyDraftId: string;
  }
): Promise<string> {
  const [inserted] = await tx
    .insert(outboxEvents)
    .values({
      ownerId: params.ownerId,
      contactId: params.contactId,
      businessConnectionId: params.businessConnectionId,
      replyDraftId: params.replyDraftId,
      eventType: "SEND_DRAFT",
      payloadJson: { draftId: params.replyDraftId },
      status: "PENDING"
    })
    .onConflictDoNothing()
    .returning({ id: outboxEvents.id });

  if (inserted) {
    return inserted.id;
  }

  const [existing] = await tx
    .select({
      id: outboxEvents.id,
      eventType: outboxEvents.eventType,
      replyDraftId: outboxEvents.replyDraftId,
      ownerId: outboxEvents.ownerId,
      contactId: outboxEvents.contactId,
      businessConnectionId: outboxEvents.businessConnectionId
    })
    .from(outboxEvents)
    .where(eq(outboxEvents.replyDraftId, params.replyDraftId));

  if (
    !existing ||
    existing.eventType !== "SEND_DRAFT" ||
    existing.replyDraftId !== params.replyDraftId ||
    existing.ownerId !== params.ownerId ||
    existing.contactId !== params.contactId ||
    existing.businessConnectionId !== params.businessConnectionId
  ) {
    throw new Error(
      `Conflicting outbox event for draft ${params.replyDraftId} does not match expected SEND_DRAFT attributes`
    );
  }

  return existing.id;
}

export class DrizzleDraftGenerationRepository implements DraftGenerationRepository {
  constructor(
    private readonly databaseUrl: string,
    private readonly learningSignalRepo?: LearningSignalRepository
  ) {}

  async hasNoContactAcknowledgementSent(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
  }): Promise<boolean> {
    const db = createHttpDb(this.databaseUrl);
    if (!db || typeof db.select !== "function") {
      return false;
    }
    return hasNoContactAcknowledgementSentQuery(db, input);
  }

  async commitBurstDraftAtomically(input: {
    burstId: string;
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
    leaseToken: string;
    shouldReply: boolean;
    triggerMessageIds: string[];
    replyToTelegramMsgId: number | null;
    analysisJson: Record<string, unknown>;
    uncertaintyScore?: number;
    draftText: string | null;
    replyRationale?: string | null;
  }): Promise<CommitBurstDraftResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
      const [ownerLookup] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      const [connLookup] = await tx
        .select({
          id: businessConnections.id,
          telegramConnectionId: businessConnections.telegramConnectionId
        })
        .from(businessConnections)
        .where(
          and(
            eq(businessConnections.id, input.businessConnectionId),
            eq(businessConnections.ownerId, input.ownerId)
          )
        );

      if (!ownerLookup || !connLookup) {
        return { outcome: "INELIGIBLE", reason: "owner_or_connection_missing" };
      }

      // Canonical lock order: 1) owner_tg -> 2) biz_conn -> 3) conversation_bursts
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`biz_conn:${connLookup.telegramConnectionId}`}, 0))`
      );

      const [burst] = await tx
        .select()
        .from(conversationBursts)
        .where(
          and(
            eq(conversationBursts.id, input.burstId),
            eq(conversationBursts.ownerId, input.ownerId),
            eq(
              conversationBursts.businessConnectionId,
              input.businessConnectionId
            ),
            eq(conversationBursts.contactId, input.contactId)
          )
        )
        .for("update");

      const dbNowMs = await sampleDbClockMs(tx);
      const dbNow = new Date(dbNowMs);

      if (
        !burst ||
        burst.status !== "PROCESSING" ||
        burst.generation !== input.expectedGeneration ||
        burst.processingLeaseToken !== input.leaseToken ||
        burst.processingLeaseUntil === null ||
        burst.processingLeaseUntil.getTime() <= dbNowMs
      ) {
        return { outcome: "SUPERSEDED" };
      }

      const [owner] = await tx
        .select()
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      const [conn] = await tx
        .select()
        .from(businessConnections)
        .where(
          and(
            eq(businessConnections.id, input.businessConnectionId),
            eq(businessConnections.ownerId, input.ownerId)
          )
        );

      const [contact] = await tx
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.id, input.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        );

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

      const windowValid =
        conv?.lastIncomingCustomerMsgAt !== null &&
        conv?.lastIncomingCustomerMsgAt !== undefined &&
        dbNowMs - conv.lastIncomingCustomerMsgAt.getTime() <=
          TWENTY_FOUR_HOURS_MINUS_60S_MS;

      const eligible =
        owner?.status === "ACTIVE" &&
        owner.consentedAt !== null &&
        conn?.status === "ACTIVE" &&
        conn.isEnabled === true &&
        conn.assistantEnabled === true &&
        conn.rightsJson.canReply === true &&
        contact !== undefined &&
        !contact.isPaused &&
        (contact.pausedUntil === null || contact.pausedUntil.getTime() <= dbNowMs) &&
        windowValid;

      await tx
        .update(conversationBursts)
        .set({
          status: "IDLE",
          isUrgent: false,
          burstStartedAt: null,
          scheduledReplyAt: null,
          maxWaitAt: null,
          processingLeaseUntil: null,
          processingLeaseToken: null,
          updatedAt: dbNow
        })
        .where(
          and(
            eq(conversationBursts.id, burst.id),
            eq(conversationBursts.status, "PROCESSING"),
            eq(conversationBursts.generation, input.expectedGeneration),
            eq(conversationBursts.processingLeaseToken, input.leaseToken)
          )
        );

      if (!eligible) {
        const reason = !windowValid
          ? "outside_24h_window"
          : "owner_connection_or_contact_ineligible";
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "SYSTEM",
          action: "BURST_DISCARDED_INELIGIBLE",
          metadataJson: {
            burstId: burst.id,
            generation: input.expectedGeneration,
            reason
          }
        });
        return { outcome: "INELIGIBLE", reason };
      }

      const boundaryAssessment = input.analysisJson?.boundaryAssessment;
      let suppressNoContactReply = false;
      if (input.shouldReply && boundaryAssessment === "EXPLICIT_NO_CONTACT") {
        suppressNoContactReply = await hasNoContactAcknowledgementSentQuery(tx, {
          ownerId: input.ownerId,
          businessConnectionId: input.businessConnectionId,
          contactId: input.contactId
        });
      }

      if (
        suppressNoContactReply ||
        !input.shouldReply ||
        !input.draftText ||
        !input.draftText.trim()
      ) {
        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "SYSTEM",
          action: "BURST_SKIPPED_NO_REPLY",
          metadataJson: {
            burstId: burst.id,
            contactId: input.contactId,
            generation: input.expectedGeneration,
            suppressedDuplicateNoContactAck: suppressNoContactReply,
            analysis: input.analysisJson
          }
        });
        return { outcome: "SKIPPED_NO_REPLY" };
      }

      const autoModeEnabled = owner.replyMode === "AUTO";
      const confidenceOk =
        typeof input.uncertaintyScore === "number" &&
        Number.isFinite(input.uncertaintyScore) &&
        input.uncertaintyScore <= owner.uncertaintyThreshold;
      const moveAllowsAutoSend = isConversationalMoveAutoSendAllowed(
        input.analysisJson?.conversationalMove
      );
      const boundaryAllowsAutoSend = isBoundaryAssessmentAutoSendAllowed(
        input.analysisJson?.boundaryAssessment
      );
      const isOneTimeAck =
        isOneTimeNoContactAck(input.analysisJson) && !suppressNoContactReply;
      const canAutoSend =
        confidenceOk &&
        (isOneTimeAck ||
          (autoModeEnabled && moveAllowsAutoSend && boundaryAllowsAutoSend));

      const [draft] = await tx
        .insert(replyDrafts)
        .values({
          ownerId: input.ownerId,
          contactId: input.contactId,
          businessConnectionId: input.businessConnectionId,
          triggerMessageIds: input.triggerMessageIds,
          analysisJson: input.analysisJson,
          planJson: {},
          draftText: input.draftText.trim(),
          evalResultJson: {},
          originMode: canAutoSend ? "AUTO" : "APPROVAL",
          status: canAutoSend ? "READY_TO_SEND" : "PENDING_APPROVAL",
          replyToTelegramMsgId: input.replyToTelegramMsgId,
          createdAt: dbNow,
          updatedAt: dbNow
        })
        .returning({ id: replyDrafts.id });

      if (!draft) {
        throw new Error("Failed to insert reply_drafts row");
      }

      if (canAutoSend) {
        const outboxEventId = await insertSendDraftOutboxOrVerifyTx(tx, {
          ownerId: input.ownerId,
          contactId: input.contactId,
          businessConnectionId: input.businessConnectionId,
          replyDraftId: draft.id
        });

        await tx.insert(auditLogs).values({
          ownerId: input.ownerId,
          actor: "SYSTEM",
          action: "BURST_AUTO_SEND_QUEUED",
          metadataJson: {
            burstId: burst.id,
            draftId: draft.id,
            outboxEventId,
            generation: input.expectedGeneration,
            uncertaintyScore: input.uncertaintyScore,
            uncertaintyThreshold: owner.uncertaintyThreshold
          }
        });

        return {
          outcome: "AUTO_SEND_QUEUED",
          draftId: draft.id,
          outboxEventId
        };
      }

      let notificationId: string | null = null;
      if (owner.configChatId) {
        const partnerLabel =
          contact.displayName ??
          (contact.username ? `@${contact.username}` : "your match");
        const rationaleLine = input.replyRationale
          ? `\n\n<i>Why: ${escapeHtml(input.replyRationale)}</i>`
          : "";
        const [notif] = await tx
          .insert(configNotifications)
          .values({
            ownerId: owner.id,
            chatId: owner.configChatId,
            idempotencyKey: `draft_approval:${draft.id}`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              parseMode: "HTML",
              text:
                `💬 <b>Draft for ${escapeHtml(partnerLabel)}</b>\n\n` +
                `<blockquote>${escapeHtml(input.draftText.trim())}</blockquote>` +
                rationaleLine,
              replyMarkup: {
                inline_keyboard: [
                  [
                    { text: "✓ Approve & Send", callback_data: `draft:approve:${draft.id}` }
                  ],
                  [
                    { text: "✎ Edit", callback_data: `draft:edit:${draft.id}` },
                    { text: "✕ Reject", callback_data: `draft:reject:${draft.id}` }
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

      await tx.insert(auditLogs).values({
        ownerId: input.ownerId,
        actor: "SYSTEM",
        action: "BURST_DRAFT_CREATED",
        metadataJson: {
          burstId: burst.id,
          draftId: draft.id,
          generation: input.expectedGeneration,
          ...(autoModeEnabled
            ? {
                autoFallbackReason: "uncertainty_above_threshold",
                uncertaintyScore: input.uncertaintyScore ?? null,
                uncertaintyThreshold: owner.uncertaintyThreshold
              }
            : {})
        }
      });

      return {
        outcome: "DRAFT_CREATED",
        draftId: draft.id,
        notificationId
      };
    });
  }

  async listPendingDraftsForOwner(
    ownerId: string,
    limit = 20
  ): Promise<
    Array<{
      id: string;
      contactId: string;
      contactLabel: string;
      draftText: string;
      replyRationale: string | null;
      createdAt: Date;
      status: "PENDING_APPROVAL";
    }>
  > {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 50);
    const db = createHttpDb(this.databaseUrl);
    const rows = await db
      .select({
        id: replyDrafts.id,
        contactId: replyDrafts.contactId,
        displayName: contacts.displayName,
        username: contacts.username,
        draftText: replyDrafts.draftText,
        analysisJson: replyDrafts.analysisJson,
        createdAt: replyDrafts.createdAt
      })
      .from(replyDrafts)
      .innerJoin(
        contacts,
        and(
          eq(contacts.id, replyDrafts.contactId),
          eq(contacts.ownerId, replyDrafts.ownerId)
        )
      )
      .where(
        and(
          eq(replyDrafts.ownerId, ownerId),
          eq(replyDrafts.status, "PENDING_APPROVAL")
        )
      )
      .orderBy(desc(replyDrafts.createdAt))
      .limit(safeLimit);

    return rows.map((r) => ({
      id: r.id,
      contactId: r.contactId,
      contactLabel:
        r.displayName?.trim() ||
        (r.username?.trim() ? `@${r.username.trim()}` : "Contact"),
      draftText: r.draftText,
      replyRationale:
        typeof (r.analysisJson as Record<string, unknown> | null)?.replyRationale ===
        "string"
          ? ((r.analysisJson as Record<string, unknown>).replyRationale as string)
          : null,
      createdAt: r.createdAt,
      status: "PENDING_APPROVAL" as const
    }));
  }

  async getDraftDetailForOwner(ownerId: string, draftId: string) {
    const db = createHttpDb(this.databaseUrl);
    const [r] = await db
      .select({
        id: replyDrafts.id,
        contactId: replyDrafts.contactId,
        displayName: contacts.displayName,
        username: contacts.username,
        draftText: replyDrafts.draftText,
        analysisJson: replyDrafts.analysisJson,
        createdAt: replyDrafts.createdAt,
        status: replyDrafts.status
      })
      .from(replyDrafts)
      .innerJoin(
        contacts,
        and(
          eq(contacts.id, replyDrafts.contactId),
          eq(contacts.ownerId, replyDrafts.ownerId)
        )
      )
      .where(and(eq(replyDrafts.id, draftId), eq(replyDrafts.ownerId, ownerId)))
      .limit(1);

    if (!r) {
      return null;
    }

    return {
      id: r.id,
      contactId: r.contactId,
      contactLabel:
        r.displayName?.trim() ||
        (r.username?.trim() ? `@${r.username.trim()}` : "Contact"),
      draftText: r.draftText,
      replyRationale:
        typeof (r.analysisJson as Record<string, unknown> | null)?.replyRationale ===
        "string"
          ? ((r.analysisJson as Record<string, unknown>).replyRationale as string)
          : null,
      createdAt: r.createdAt,
      status: r.status
    };
  }

  async approveDraftAtomically(input: {
    updateId?: number;
    ownerId: string;
    draftId: string;
    notification?: Parameters<DraftGenerationRepository["approveDraftAtomically"]>[0]["notification"];
  }): Promise<DraftDecisionResult> {
    return this.resolveApproveOrEdit({
      mode: "APPROVE",
      ...(input.updateId !== undefined ? { updateId: input.updateId } : {}),
      ownerId: input.ownerId,
      draftId: input.draftId,
      ...(input.notification ? { notification: input.notification } : {})
    });
  }

  async editAndApproveDraftAtomically(input: {
    updateId?: number;
    ownerId: string;
    draftId: string;
    editedText: string;
    sourceKey: string;
    notification?: Parameters<DraftGenerationRepository["editAndApproveDraftAtomically"]>[0]["notification"];
  }): Promise<DraftDecisionResult> {
    return this.resolveApproveOrEdit({
      mode: "EDIT_AND_APPROVE",
      ...(input.updateId !== undefined ? { updateId: input.updateId } : {}),
      ownerId: input.ownerId,
      draftId: input.draftId,
      editedText: input.editedText,
      sourceKey: input.sourceKey,
      ...(input.notification ? { notification: input.notification } : {})
    });
  }

  async rejectDraftAtomically(input: {
    updateId?: number;
    ownerId: string;
    draftId: string;
    sourceKey: string;
    notification?: Parameters<DraftGenerationRepository["rejectDraftAtomically"]>[0]["notification"];
  }): Promise<DraftDecisionResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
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

      const [ownerLookup] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId,
          interactionStateJson: owners.interactionStateJson
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!ownerLookup) {
        return { outcome: "ALREADY_RESOLVED", currentStatus: null };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );

      const [draft] = await tx
        .select()
        .from(replyDrafts)
        .where(
          and(
            eq(replyDrafts.id, input.draftId),
            eq(replyDrafts.ownerId, input.ownerId)
          )
        )
        .for("update");

      if (!draft || draft.status !== "PENDING_APPROVAL") {
        return {
          outcome: "ALREADY_RESOLVED",
          currentStatus: draft?.status ?? null
        };
      }

      const dbNowMs = await sampleDbClockMs(tx);
      const dbNow = new Date(dbNowMs);

      await tx
        .update(replyDrafts)
        .set({
          status: "REJECTED",
          updatedAt: dbNow
        })
        .where(
          and(
            eq(replyDrafts.id, draft.id),
            eq(replyDrafts.status, "PENDING_APPROVAL")
          )
        );

      if (
        ownerLookup.interactionStateJson?.awaiting === "EDIT_DRAFT" &&
        ownerLookup.interactionStateJson.draftId === draft.id
      ) {
        await tx
          .update(owners)
          .set({ interactionStateJson: null, updatedAt: dbNow })
          .where(eq(owners.id, input.ownerId));
      }

      if (this.learningSignalRepo) {
        await this.learningSignalRepo.recordFeedbackTx(
          tx,
          {
            ownerTelegramUserId: ownerLookup.telegramUserId,
            ownerAdvisoryLockHeld: true
          },
          {
            ownerId: input.ownerId,
            contactId: draft.contactId,
            scope: "CONTACT_ADAPTATION",
            signalType: "DRAFT_REJECTED",
            sourceKey: input.sourceKey,
            payloadJson: {
              draftId: draft.id,
              rejectedTextLength: draft.draftText.length
            }
          }
        );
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
            ...(input.notification.targetTelegramMessageId !== undefined
              ? {
                  targetTelegramMessageId:
                    input.notification.targetTelegramMessageId
                }
              : {}),
            payloadJson: input.notification.payloadJson,
            status: "PENDING"
          })
          .onConflictDoNothing()
          .returning({ id: configNotifications.id });
        notificationId = notif?.id ?? null;
      }

      await tx.insert(auditLogs).values({
        ownerId: input.ownerId,
        actor: "OWNER",
        action: "DRAFT_REJECTED",
        metadataJson: { draftId: draft.id }
      });

      return {
        outcome: "REJECTED",
        notificationId
      };
    });
  }

  private async resolveApproveOrEdit(
    input:
      | {
          mode: "APPROVE";
          updateId?: number;
          ownerId: string;
          draftId: string;
          notification?: Parameters<DraftGenerationRepository["approveDraftAtomically"]>[0]["notification"];
        }
      | {
          mode: "EDIT_AND_APPROVE";
          updateId?: number;
          ownerId: string;
          draftId: string;
          editedText: string;
          sourceKey: string;
          notification?: Parameters<DraftGenerationRepository["editAndApproveDraftAtomically"]>[0]["notification"];
        }
  ): Promise<DraftDecisionResult> {
    return withTransaction(this.databaseUrl, async (tx) => {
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

      const [ownerLookup] = await tx
        .select({
          id: owners.id,
          telegramUserId: owners.telegramUserId,
          status: owners.status
        })
        .from(owners)
        .where(eq(owners.id, input.ownerId));

      if (!ownerLookup) {
        return { outcome: "ALREADY_RESOLVED", currentStatus: null };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`owner_tg:${ownerLookup.telegramUserId}`}, 0))`
      );

      const [draft] = await tx
        .select()
        .from(replyDrafts)
        .where(
          and(
            eq(replyDrafts.id, input.draftId),
            eq(replyDrafts.ownerId, input.ownerId)
          )
        )
        .for("update");

      if (!draft || draft.status !== "PENDING_APPROVAL") {
        return {
          outcome: "ALREADY_RESOLVED",
          currentStatus: draft?.status ?? null
        };
      }

      const dbNowMs = await sampleDbClockMs(tx);
      const dbNow = new Date(dbNowMs);

      const [conn] = await tx
        .select()
        .from(businessConnections)
        .where(
          and(
            eq(businessConnections.id, draft.businessConnectionId),
            eq(businessConnections.ownerId, input.ownerId)
          )
        );

      const [contact] = await tx
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.id, draft.contactId),
            eq(contacts.ownerId, input.ownerId)
          )
        );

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
              draft.businessConnectionId
            ),
            eq(connectionConversations.contactId, draft.contactId)
          )
        );

      const windowValid =
        conv?.lastIncomingCustomerMsgAt !== null &&
        conv?.lastIncomingCustomerMsgAt !== undefined &&
        dbNowMs - conv.lastIncomingCustomerMsgAt.getTime() <=
          TWENTY_FOUR_HOURS_MINUS_60S_MS;

      const contactNotPaused =
        contact !== undefined &&
        !contact.isPaused &&
        (contact.pausedUntil === null || contact.pausedUntil.getTime() <= dbNowMs);

      const eligible =
        ownerLookup.status === "ACTIVE" &&
        conn?.status === "ACTIVE" &&
        conn.isEnabled === true &&
        conn.assistantEnabled === true &&
        conn.rightsJson.canReply === true &&
        contactNotPaused &&
        windowValid;

      if (!eligible) {
        const reason = !windowValid
          ? "telegram_24h_window_expired"
          : contact !== undefined && !contactNotPaused
            ? "contact_paused"
            : "owner_or_connection_ineligible";

        await tx
          .update(replyDrafts)
          .set({
            status: "CANCELLED_STALE",
            staleReason: reason,
            updatedAt: dbNow
          })
          .where(
            and(
              eq(replyDrafts.id, draft.id),
              eq(replyDrafts.status, "PENDING_APPROVAL")
            )
          );

        if (input.mode === "EDIT_AND_APPROVE") {
          await tx
            .update(owners)
            .set({ interactionStateJson: null, updatedAt: dbNow })
            .where(eq(owners.id, input.ownerId));
        }

        let cancelNotifId: string | null = null;
        if (input.notification) {
          const [cancelNotif] = await tx
            .insert(configNotifications)
            .values({
              ownerId: input.ownerId,
              chatId: input.notification.chatId,
              idempotencyKey: `${input.notification.idempotencyKey}:CANCELLED`,
              kind: "SEND_MESSAGE",
              payloadJson: {
                text: "This draft can no longer be sent because the connection is inactive or the 24-hour reply window expired."
              },
              status: "PENDING"
            })
            .onConflictDoNothing()
            .returning({ id: configNotifications.id });
          cancelNotifId = cancelNotif?.id ?? null;
        }

        return {
          outcome: "CANCELLED_INELIGIBLE",
          reason,
          notificationId: cancelNotifId
        };
      }

      const finalDraftText =
        input.mode === "EDIT_AND_APPROVE"
          ? input.editedText.trim()
          : draft.draftText;

      if (!finalDraftText) {
        throw new Error("Edited draft text cannot be empty");
      }

      await tx
        .update(replyDrafts)
        .set({
          draftText: finalDraftText,
          status: "READY_TO_SEND",
          updatedAt: dbNow
        })
        .where(
          and(
            eq(replyDrafts.id, draft.id),
            eq(replyDrafts.status, "PENDING_APPROVAL")
          )
        );

      if (input.mode === "EDIT_AND_APPROVE") {
        await tx
          .update(owners)
          .set({ interactionStateJson: null, updatedAt: dbNow })
          .where(eq(owners.id, input.ownerId));

        if (this.learningSignalRepo) {
          await this.learningSignalRepo.recordFeedbackTx(
            tx,
            {
              ownerTelegramUserId: ownerLookup.telegramUserId,
              ownerAdvisoryLockHeld: true
            },
            {
              ownerId: input.ownerId,
              contactId: draft.contactId,
              scope: "CONTACT_ADAPTATION",
              signalType: "DRAFT_EDITED",
              sourceKey: input.sourceKey,
              payloadJson: {
                draftId: draft.id,
                originalDraftLength: draft.draftText.length,
                editedText: finalDraftText
              }
            }
          );
        }
      }

      const outboxEventId = await insertSendDraftOutboxOrVerifyTx(tx, {
        ownerId: input.ownerId,
        contactId: draft.contactId,
        businessConnectionId: draft.businessConnectionId,
        replyDraftId: draft.id
      });

      let notificationId: string | null = null;
      if (input.notification) {
        const [notif] = await tx
          .insert(configNotifications)
          .values({
            ownerId: input.ownerId,
            chatId: input.notification.chatId,
            idempotencyKey: input.notification.idempotencyKey,
            kind: input.notification.kind,
            ...(input.notification.targetTelegramMessageId !== undefined
              ? {
                  targetTelegramMessageId:
                    input.notification.targetTelegramMessageId
                }
              : {}),
            payloadJson: input.notification.payloadJson,
            status: "PENDING"
          })
          .onConflictDoNothing()
          .returning({ id: configNotifications.id });
        notificationId = notif?.id ?? null;
      }

      await tx.insert(auditLogs).values({
        ownerId: input.ownerId,
        actor: "OWNER",
        action:
          input.mode === "EDIT_AND_APPROVE"
            ? "DRAFT_EDITED_AND_APPROVED"
            : "DRAFT_APPROVED",
        metadataJson: {
          draftId: draft.id,
          outboxEventId
        }
      });

      return {
        outcome: "APPROVED",
        outboxEventId,
        notificationId
      };
    });
  }
}

async function hasNoContactAcknowledgementSentQuery(
  db: HttpDb | TransactionHandle,
  input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
  }
): Promise<boolean> {
  const [latestAck] = await db
    .select({
      id: replyDrafts.id,
      createdAt: replyDrafts.createdAt
    })
    .from(replyDrafts)
    .where(
      and(
        eq(replyDrafts.ownerId, input.ownerId),
        eq(replyDrafts.businessConnectionId, input.businessConnectionId),
        eq(replyDrafts.contactId, input.contactId),
        inArray(replyDrafts.status, [
          "PENDING_APPROVAL",
          "READY_TO_SEND",
          "SENDING",
          "SENT",
          "FAILED_RETRYABLE",
          "DELIVERY_UNKNOWN"
        ]),
        sql`${replyDrafts.analysisJson}->>'boundaryAssessment' = 'EXPLICIT_NO_CONTACT'`,
        sql`${replyDrafts.analysisJson}->>'conversationalMove' = 'RESPECTFUL_EXIT'`
      )
    )
    .orderBy(desc(replyDrafts.createdAt))
    .limit(1);

  if (!latestAck) {
    return false;
  }

  const [laterOwnerMsg] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.ownerId, input.ownerId),
        eq(messages.businessConnectionId, input.businessConnectionId),
        eq(messages.contactId, input.contactId),
        eq(messages.senderRole, "OWNER_MANUAL"),
        eq(messages.isDeleted, false),
        gt(messages.sentAt, latestAck.createdAt)
      )
    )
    .limit(1);

  if (laterOwnerMsg) {
    return false;
  }

  const [laterResumedDraft] = await db
    .select({ id: replyDrafts.id })
    .from(replyDrafts)
    .where(
      and(
        eq(replyDrafts.ownerId, input.ownerId),
        eq(replyDrafts.businessConnectionId, input.businessConnectionId),
        eq(replyDrafts.contactId, input.contactId),
        eq(replyDrafts.status, "SENT"),
        gt(replyDrafts.createdAt, latestAck.createdAt),
        sql`${replyDrafts.analysisJson}->>'boundaryAssessment' IN ('CLEAR_POST_NO_CONTACT_REENGAGEMENT', 'POST_NO_CONTACT_REENGAGEMENT', 'NONE', 'PLAYFUL_RESISTANCE')`
      )
    )
    .limit(1);

  return !laterResumedDraft;
}

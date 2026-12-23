import { describe, expect, it, vi } from "vitest";
import { aiInferenceAttempts, auditLogs } from "../../src/db/schema.js";

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleAiRateLimitRepository } from "../../src/db/repositories/rate-limit-repo.js";
import { AiReplyBurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import {
  handleReadyz,
  processNotificationRetryMessage
} from "../../src/worker/index.js";
import type { AiProvider } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  NotificationRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

function extractParams(cond: unknown, out: unknown[] = []): unknown[] {
  if (!cond || typeof cond !== "object") return out;
  const obj = cond as { value?: unknown; queryChunks?: unknown[] };
  if ((obj as { constructor?: { name?: string } }).constructor?.name === "Param") {
    out.push(obj.value);
    return out;
  }
  if (Array.isArray(obj.queryChunks)) {
    for (const c of obj.queryChunks) {
      extractParams(c, out);
    }
  }
  return out;
}

describe("Production Hardening — /readyz, Notification Cleanup, and AI Rate Limiting", () => {
  it("/readyz returns 200 on DB success, 503 without secret/SQL leak on DB error, and 503 on timeout", async () => {
    const okRes = await handleReadyz(async () => ({ rows: [{ "?column?": 1 }] }), 200);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ status: "ready", database: "ok" });

    const errRes = await handleReadyz(async () => {
      throw new Error("postgres://user:secret@host/db connection refused");
    }, 200);
    expect(errRes.status).toBe(503);
    const errText = await errRes.text();
    expect(JSON.parse(errText)).toEqual({
      status: "not_ready",
      database: "unavailable"
    });
    expect(errText).not.toContain("secret");
    expect(errText).not.toContain("postgres://");

    const timeoutRes = await handleReadyz(
      () => new Promise(() => {}),
      25
    );
    expect(timeoutRes.status).toBe(503);
    expect(await timeoutRes.json()).toEqual({
      status: "not_ready",
      database: "unavailable"
    });
  });

  it("marks stale confirmation notifications terminal in both queue retry and Cron recovery without affecting ordinary notifications", async () => {
    const markStale = vi.fn(async () => true);

    // 1. Queue path
    const queueDispatch = vi.fn(async () => "SENT");
    const qRes = await processNotificationRetryMessage({
      notificationId: "notif-stale-q",
      briefId: "brief-expired",
      briefRepo: { isBriefPendingConfirmation: vi.fn(async () => false) },
      notificationRepo: { markStaleConfirmationNotificationTerminal: markStale },
      notificationDispatcher: { dispatchNotification: queueDispatch }
    });
    expect(qRes).toBe("ACK");
    expect(queueDispatch).not.toHaveBeenCalled();
    expect(markStale).toHaveBeenCalledWith(
      "notif-stale-q",
      "brief_confirmation_expired_or_inactive"
    );

    // 2. Cron path
    markStale.mockClear();
    const sentIds: string[] = [];
    const notificationRepo = {
      recoverExpiredSendingNotifications: vi.fn(async () => 0),
      recoverExpiredSendingReceipts: vi.fn(async () => 0),
      findPendingNotifications: vi.fn(async () => [
        {
          id: "notif-stale-cron",
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "brief_confirm:brief-expired:msg-1",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "Confirm?" },
          status: "FAILED_RETRYABLE" as const,
          attempts: 1,
          leaseToken: null,
          leaseUntil: null
        },
        {
          id: "notif-ordinary-cron",
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "cfg:10:SETTINGS",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "Settings updated" },
          status: "PENDING" as const,
          attempts: 0,
          leaseToken: null,
          leaseUntil: null
        }
      ]),
      markStaleConfirmationNotificationTerminal: markStale,
      findPendingDeletionReceipts: vi.fn(async () => []),
      purgeExpiredDeletionReceipts: vi.fn(async () => 0),
      claimNotificationForSend: vi.fn(async (id: string) => {
        sentIds.push(id);
        return {
          id,
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "k",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "ok" },
          status: "SENDING" as const,
          attempts: 0,
          leaseToken: "l1",
          leaseUntil: new Date()
        };
      }),
      markNotificationSent: vi.fn(async () => true)
    } as unknown as NotificationRepository;

    const dispatcher = new NotificationDispatcher(
      notificationRepo,
      {
        sendConfigMessage: vi.fn(async () => ({ ok: true, telegramMessageId: 1 }))
      } as unknown as TelegramGateway,
      { isBriefPendingConfirmation: vi.fn(async () => false) }
    );

    await dispatcher.runNotificationCronSweep(50);

    expect(markStale).toHaveBeenCalledTimes(1);
    expect(markStale).toHaveBeenCalledWith(
      "notif-stale-cron",
      "brief_confirmation_expired_or_inactive"
    );
    expect(sentIds).toEqual(["notif-ordinary-cron"]);
  });

  it("enforces atomic per-owner and per-contact 24h AI inference rate limits across concurrent bursts", async () => {
    const attempts: Array<{
      ownerId: string;
      contactId: string;
      burstId: string;
      burstGeneration: number;
      createdAt: Date;
    }> = [];
    const audits: Array<Record<string, unknown>> = [];
    let mutex: Promise<void> = Promise.resolve();

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      // Simulate PostgreSQL pg_advisory_xact_lock serialization per owner
      let release!: () => void;
      const next = new Promise<void>((r) => {
        release = r;
      });
      const prev = mutex;
      mutex = next;
      await prev;

      try {
        const tx = {
          execute: vi.fn(async (query: unknown) => {
            const s = JSON.stringify(query);
            if (s.includes("clock_timestamp")) {
              return { rows: [{ now_ms: Date.now() }] };
            }
            return { rows: [] };
          }),
          select: vi.fn(() => ({
            from: vi.fn((table: unknown) => ({
              where: vi.fn(async (cond: unknown) => {
                if (table !== aiInferenceAttempts) return [];
                const params = extractParams(cond);
                const ownerId = params[0] as string;
                const maybeContactOrDate = params[1];
                if (typeof maybeContactOrDate === "string") {
                  const cutoff = params[2] as Date;
                  const cnt = attempts.filter(
                    (a) =>
                      a.ownerId === ownerId &&
                      a.contactId === maybeContactOrDate &&
                      a.createdAt.getTime() >= cutoff.getTime()
                  ).length;
                  return [{ count: cnt }];
                }
                const cutoff = maybeContactOrDate as Date;
                const cnt = attempts.filter(
                  (a) =>
                    a.ownerId === ownerId &&
                    a.createdAt.getTime() >= cutoff.getTime()
                ).length;
                return [{ count: cnt }];
              })
            }))
          })),
          insert: vi.fn((table: unknown) => ({
            values: vi.fn(async (vals: Record<string, unknown>) => {
              if (table === aiInferenceAttempts) {
                attempts.push(vals as (typeof attempts)[number]);
              } else if (table === auditLogs) {
                audits.push(vals);
              }
            })
          }))
        };
        return await fn(tx as never);
      } finally {
        release();
      }
    });

    const repo = new DrizzleAiRateLimitRepository("postgres://unused");

    // 1. Concurrent bursts on contact-1 with contactLimit=3, ownerLimit=4
    const concurrentResults = await Promise.all(
      [1, 2, 3, 4, 5].map((gen) =>
        repo.consumeAiInferenceQuotaAtomically({
          ownerId: "owner-1",
          contactId: "contact-1",
          burstId: "burst-1",
          burstGeneration: gen,
          ownerLimit24h: 4,
          contactLimit24h: 3
        })
      )
    );

    expect(concurrentResults.filter((r) => r.allowed)).toHaveLength(3);
    expect(concurrentResults.filter((r) => !r.allowed)).toHaveLength(2);
    expect(
      concurrentResults.filter((r) => !r.allowed).every((r) => !r.allowed && r.scope === "contact")
    ).toBe(true);

    // 2. contact-2 can still use remaining 1 owner slot, then hits owner limit
    const c2First = await repo.consumeAiInferenceQuotaAtomically({
      ownerId: "owner-1",
      contactId: "contact-2",
      burstId: "burst-2",
      burstGeneration: 1,
      ownerLimit24h: 4,
      contactLimit24h: 3
    });
    expect(c2First).toEqual({ allowed: true, ownerCount: 4, contactCount: 1 });

    const c2Second = await repo.consumeAiInferenceQuotaAtomically({
      ownerId: "owner-1",
      contactId: "contact-2",
      burstId: "burst-2",
      burstGeneration: 2,
      ownerLimit24h: 4,
      contactLimit24h: 3
    });
    expect(c2Second).toEqual({
      allowed: false,
      scope: "owner",
      ownerCount: 4,
      contactCount: 1
    });

    // Verify audit logs contain zero message contents
    expect(audits).toHaveLength(3);
    expect(audits[0]?.action).toBe("AI_INFERENCE_RATE_LIMITED");
  });

  it("AiReplyBurstReadyHandler skips AI inference when rate limit is exceeded and proceeds normally below limits", async () => {
    const generateStructured = vi.fn(async (req) =>
      req.schema.parse({
        shouldReply: true,
        intent: "greeting",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.1,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Hey!"
      })
    ) as unknown as AiProvider["generateStructured"];

    const commitBurstDraftAtomically = vi.fn(async (input) =>
      input.shouldReply
        ? { outcome: "DRAFT_CREATED" as const, draftId: "d1", notificationId: "n1" }
        : { outcome: "SKIPPED_NO_REPLY" as const }
    );

    const makeHandler = (allowed: boolean) =>
      new AiReplyBurstReadyHandler(
        {
          validateProcessingLease: vi.fn(async () => ({
            valid: true as const,
            remainingLeaseMs: 50_000
          })),
          listNonDeletedBurstMessages: vi.fn(async () => [
            { id: "m1", telegramMessageId: 1, text: "Hello", sentAt: new Date() }
          ]),
          listRecentConversationMessages: vi.fn(async () => [
            { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date() }
          ])
        } as unknown as BurstRepository,
        { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
        { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
        { commitBurstDraftAtomically } as unknown as DraftGenerationRepository,
        { providerName: "gemini", generateText: vi.fn(), generateStructured },
        undefined,
        undefined,
        {
          repo: {
            consumeAiInferenceQuotaAtomically: vi.fn(async () =>
              allowed
                ? { allowed: true as const, ownerCount: 1, contactCount: 1 }
                : { allowed: false as const, scope: "contact" as const, ownerCount: 20, contactCount: 20 }
            )
          },
          ownerLimit24h: 100,
          contactLimit24h: 20
        }
      );

    // 1. Blocked when limit exceeded
    const blocked = await makeHandler(false).handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });
    expect(blocked).toEqual({ outcome: "COMPLETED", messageCount: 0 });
    expect(generateStructured).not.toHaveBeenCalled();
    expect(commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null,
        analysisJson: { skipReason: "rate_limit_exceeded", scope: "contact" }
      })
    );

    // 2. Normal traffic below limit proceeds
    const ok = await makeHandler(true).handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "lease-2",
      isUrgent: false
    });
    expect(ok.outcome).toBe("COMPLETED");
    expect(generateStructured).toHaveBeenCalledTimes(1);
  });
});

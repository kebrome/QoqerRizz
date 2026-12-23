import { describe, expect, it, vi } from "vitest";
import {
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBursts,
  outboxEvents,
  owners,
  replyDrafts
} from "../../src/db/schema.js";

function extractSqlStrings(chunk: unknown): string {
  if (chunk === null || chunk === undefined) return "";
  if (typeof chunk === "string" || typeof chunk === "number") {
    return String(chunk);
  }
  if (typeof chunk === "object") {
    const obj = chunk as { value?: unknown; queryChunks?: unknown[] };
    if (Array.isArray(obj.value)) {
      return obj.value.map(extractSqlStrings).join("");
    }
    if (obj.value !== undefined) {
      return String(obj.value);
    }
    if (Array.isArray(obj.queryChunks)) {
      return obj.queryChunks.map(extractSqlStrings).join("");
    }
  }
  return "";
}

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import {
  DrizzleDraftGenerationRepository,
  insertSendDraftOutboxOrVerifyTx
} from "../../src/db/repositories/draft-generation-repo.js";
import type { LearningSignalRepository } from "../../src/ports/repositories.js";

const sampleNotification = {
  chatId: 1001,
  idempotencyKey: "decision:draft-1:777",
  kind: "SEND_MESSAGE" as const,
  text: "Draft updated.",
  payloadJson: {}
};

describe("DrizzleDraftGenerationRepository (Milestone 3A)", () => {
  it("commitBurstDraftAtomically acquires owner_tg -> biz_conn locks, uses clock_timestamp(), creates PENDING_APPROVAL draft and config_notification", async () => {
    const ops: string[] = [];
    const insertedDrafts: Array<Record<string, unknown>> = [];
    const insertedNotifs: Array<Record<string, unknown>> = [];
    const dbNowMs = 1_700_000_100_000;

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (sqlObj: unknown) => {
          const rendered = extractSqlStrings(sqlObj);
          if (rendered.includes("pg_advisory_xact_lock")) {
            const match = rendered.match(/(owner_tg:[^\s)'",]+|biz_conn:[^\s)'",]+)/);
            ops.push(`lock:${match?.[0] ?? rendered}`);
            return { rows: [] };
          }
          if (rendered.includes("clock_timestamp()")) {
            ops.push("clock_timestamp");
            return { rows: [{ now_ms: dbNowMs }] };
          }
          return { rows: [] };
        }),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) {
              rows = [
                {
                  id: "owner-1",
                  telegramUserId: 1001,
                  configChatId: 1001,
                  status: "ACTIVE",
                  isPaused: false
                }
              ];
            } else if (table === businessConnections) {
              rows = [
                {
                  id: "conn-1",
                  ownerId: "owner-1",
                  telegramConnectionId: "tg-conn-1",
                  status: "ACTIVE",
                  isEnabled: true,
                  canReply: true,
                  rightsJson: { canReply: true },
                  assistantEnabled: true,
                  needsReactivation: false
                }
              ];
            } else if (table === contacts) {
              rows = [
                {
                  id: "contact-1",
                  ownerId: "owner-1",
                  displayName: "Blen",
                  username: "blen_x",
                  isPaused: false,
                  pausedUntil: null,
                  isBlocked: false,
                  isAutoReplyEnabled: true
                }
              ];
            } else if (table === connectionConversations) {
              rows = [
                {
                  id: "conv-1",
                  lastIncomingCustomerMsgAt: new Date(dbNowMs - 60_000)
                }
              ];
            } else if (table === conversationBursts) {
              rows = [
                {
                  id: "burst-1",
                  ownerId: "owner-1",
                  businessConnectionId: "conn-1",
                  contactId: "contact-1",
                  status: "PROCESSING",
                  generation: 2,
                  processingLeaseToken: "lease-1",
                  processingLeaseUntil: new Date(dbNowMs + 30_000)
                }
              ];
            }
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: (table: unknown) => ({
          set: (vals: Record<string, unknown>) => ({
            where: async () => {
              if (table === conversationBursts) {
                ops.push(`burst_update:${String(vals.status)}`);
              }
              return { rowCount: 1 };
            }
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === replyDrafts) insertedDrafts.push(vals);
            if (table === configNotifications) insertedNotifs.push(vals);
            const row = {
              id: table === replyDrafts ? "draft-99" : "notif-99",
              ...vals
            };
            const chain = Promise.resolve([row]) as unknown as Promise<unknown[]> & {
              onConflictDoNothing: () => typeof chain;
              returning: () => Promise<unknown[]>;
            };
            chain.onConflictDoNothing = () => chain;
            chain.returning = async () => [row];
            return chain;
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository("postgres://fake");
    const result = await repo.commitBurstDraftAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "lease-1",
      shouldReply: true,
      triggerMessageIds: ["msg-1"],
      replyToTelegramMsgId: 700,
      analysisJson: { intent: "banter" },
      replyRationale: "Playful match.",
      draftText: "bold of you to assume i sleep"
    });

    expect(result).toEqual({
      outcome: "DRAFT_CREATED",
      draftId: "draft-99",
      notificationId: "notif-99"
    });
    expect(ops).toEqual([
      "lock:owner_tg:1001",
      "lock:biz_conn:tg-conn-1",
      "clock_timestamp",
      "burst_update:IDLE"
    ]);
    expect(insertedDrafts).toHaveLength(1);
    expect(insertedDrafts[0]?.status).toBe("PENDING_APPROVAL");
    expect(insertedNotifs).toHaveLength(1);
    expect(insertedNotifs[0]?.idempotencyKey).toBe("draft_approval:draft-99");
  });

  it("commitBurstDraftAtomically returns SUPERSEDED when burst lease is expired", async () => {
    const dbNowMs = 1_700_000_100_000;
    const insertedDrafts: Array<Record<string, unknown>> = [];

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (sqlObj: unknown) => {
          const rendered = extractSqlStrings(sqlObj);
          if (rendered.includes("clock_timestamp()")) {
            return { rows: [{ now_ms: dbNowMs }] };
          }
          return { rows: [] };
        }),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) rows = [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE", isPaused: false }];
            else if (table === businessConnections) rows = [{ id: "conn-1", telegramConnectionId: "tg-conn-1", status: "ACTIVE", isEnabled: true, canReply: true, assistantEnabled: true, needsReactivation: false }];
            else if (table === contacts) rows = [{ id: "contact-1", isPaused: false, pausedUntil: null, isBlocked: false, isAutoReplyEnabled: true }];
            else if (table === connectionConversations) rows = [{ id: "conv-1", lastContactMessageAt: new Date(dbNowMs - 10_000) }];
            else if (table === conversationBursts) {
              rows = [
                {
                  id: "burst-1",
                  status: "PROCESSING",
                  generation: 2,
                  processingLeaseToken: "lease-1",
                  processingLeaseUntil: new Date(dbNowMs - 1000)
                }
              ];
            }
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === replyDrafts) insertedDrafts.push(vals);
            return Promise.resolve([]);
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository("postgres://fake");
    const result = await repo.commitBurstDraftAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "lease-1",
      shouldReply: true,
      triggerMessageIds: ["msg-1"],
      replyToTelegramMsgId: 700,
      analysisJson: {},
      draftText: "hey"
    });

    expect(result).toEqual({ outcome: "SUPERSEDED" });
    expect(insertedDrafts).toHaveLength(0);
  });

  it("commitBurstDraftAtomically returns INELIGIBLE when outside 24h window", async () => {
    const dbNowMs = 1_700_000_100_000;
    const insertedDrafts: Array<Record<string, unknown>> = [];

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (sqlObj: unknown) => {
          const rendered = extractSqlStrings(sqlObj);
          if (rendered.includes("clock_timestamp()")) {
            return { rows: [{ now_ms: dbNowMs }] };
          }
          return { rows: [] };
        }),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) rows = [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE", isPaused: false }];
            else if (table === businessConnections) rows = [{ id: "conn-1", telegramConnectionId: "tg-conn-1", status: "ACTIVE", isEnabled: true, canReply: true, rightsJson: { canReply: true }, assistantEnabled: true, needsReactivation: false }];
            else if (table === contacts) rows = [{ id: "contact-1", isPaused: false, pausedUntil: null, isBlocked: false, isAutoReplyEnabled: true }];
            else if (table === connectionConversations) {
              rows = [{ id: "conv-1", lastIncomingCustomerMsgAt: new Date(dbNowMs - 25 * 60 * 60 * 1000) }];
            } else if (table === conversationBursts) {
              rows = [
                {
                  id: "burst-1",
                  status: "PROCESSING",
                  generation: 2,
                  processingLeaseToken: "lease-1",
                  processingLeaseUntil: new Date(dbNowMs + 30_000)
                }
              ];
            }
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: () => ({
          set: () => ({
            where: async () => ({ rowCount: 1 })
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === replyDrafts) insertedDrafts.push(vals);
            return Promise.resolve([]);
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository("postgres://fake");
    const result = await repo.commitBurstDraftAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "lease-1",
      shouldReply: true,
      triggerMessageIds: ["msg-1"],
      replyToTelegramMsgId: 700,
      analysisJson: {},
      draftText: "hey"
    });

    expect(result).toEqual({ outcome: "INELIGIBLE", reason: "outside_24h_window" });
    expect(insertedDrafts).toHaveLength(0);
  });

  it("approveDraftAtomically deduplicates repeated updateId", async () => {
    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [] })),
        insert: () => ({
          values: () => ({
            onConflictDoNothing: () => ({
              returning: async () => []
            })
          })
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository("postgres://fake");
    const res = await repo.approveDraftAtomically({
      ownerId: "owner-1",
      draftId: "draft-1",
      updateId: 777,
      notification: sampleNotification
    });
    expect(res).toEqual({ outcome: "DEDUPLICATED" });
  });

  it("editAndApproveDraftAtomically refuses SENDING/SENT drafts with ALREADY_RESOLVED", async () => {
    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [] })),
        insert: () => ({
          values: () => ({
            onConflictDoNothing: () => ({
              returning: async () => [{ telegramUpdateId: 778 }]
            })
          })
        }),
        select: () => ({
          from: (table: unknown) => {
            const rows =
              table === owners
                ? [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE", isPaused: false }]
                : [
                    {
                      id: "draft-1",
                      ownerId: "owner-1",
                      contactId: "contact-1",
                      businessConnectionId: "conn-1",
                      status: "SENDING",
                      draftText: "old"
                    }
                  ];
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository("postgres://fake");
    const res = await repo.editAndApproveDraftAtomically({
      updateId: 778,
      ownerId: "owner-1",
      draftId: "draft-1",
      editedText: "new text",
      sourceKey: "draft:draft-1:edited",
      notification: sampleNotification
    });
    expect(res).toEqual({ outcome: "ALREADY_RESOLVED", currentStatus: "SENDING" });
  });

  it("editAndApproveDraftAtomically updates draftText, records DRAFT_EDITED feedback, and inserts SEND_DRAFT with { draftId }", async () => {
    const dbNowMs = 1_700_000_100_000;
    const insertedOutbox: Array<Record<string, unknown>> = [];
    const updatedDrafts: Array<Record<string, unknown>> = [];
    const learningSignalRepo: LearningSignalRepository = {
      recordFeedbackTx: vi.fn(async () => ({
        inserted: true,
        idempotencyKey: "k",
        signalId: "sig-1"
      })),
      recordFeedbackAtomically: vi.fn(),
      listRecentPartnerFeedback: vi.fn()
    };

    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async (sqlObj: unknown) => {
          const rendered = extractSqlStrings(sqlObj);
          if (rendered.includes("clock_timestamp()")) {
            return { rows: [{ now_ms: dbNowMs }] };
          }
          return { rows: [] };
        }),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) rows = [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE", isPaused: false }];
            else if (table === replyDrafts) {
              rows = [
                {
                  id: "draft-1",
                  ownerId: "owner-1",
                  contactId: "contact-1",
                  businessConnectionId: "conn-1",
                  status: "PENDING_APPROVAL",
                  draftText: "original draft"
                }
              ];
            } else if (table === businessConnections) {
              rows = [{ id: "conn-1", telegramConnectionId: "tg-conn-1", status: "ACTIVE", isEnabled: true, canReply: true, rightsJson: { canReply: true }, assistantEnabled: true, needsReactivation: false }];
            } else if (table === contacts) {
              rows = [{ id: "contact-1", isPaused: false, pausedUntil: null, isBlocked: false, isAutoReplyEnabled: true }];
            } else if (table === connectionConversations) {
              rows = [{ id: "conv-1", lastIncomingCustomerMsgAt: new Date(dbNowMs - 10_000) }];
            }
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: (table: unknown) => ({
          set: (vals: Record<string, unknown>) => ({
            where: () => {
              if (table === replyDrafts) updatedDrafts.push(vals);
              return {
                returning: async () => [{ id: "draft-1" }]
              };
            }
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === outboxEvents) insertedOutbox.push(vals);
            const row = { id: "outbox-1", ...vals };
            const chain = Promise.resolve([row]) as unknown as Promise<unknown[]> & {
              onConflictDoNothing: () => typeof chain;
              returning: () => Promise<unknown[]>;
            };
            chain.onConflictDoNothing = () => chain;
            chain.returning = async () => [row];
            return chain;
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository(
      "postgres://fake",
      learningSignalRepo
    );
    const res = await repo.editAndApproveDraftAtomically({
      ownerId: "owner-1",
      draftId: "draft-1",
      editedText: "edited draft",
      updateId: 888,
      sourceKey: "draft:draft-1:edited",
      notification: sampleNotification
    });

    expect(res).toEqual({
      outcome: "APPROVED",
      outboxEventId: "outbox-1",
      notificationId: "outbox-1"
    });
    expect(updatedDrafts[0]?.draftText).toBe("edited draft");
    expect(updatedDrafts[0]?.status).toBe("READY_TO_SEND");
    expect(learningSignalRepo.recordFeedbackTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        ownerTelegramUserId: 1001,
        ownerAdvisoryLockHeld: true
      }),
      expect.objectContaining({
        ownerId: "owner-1",
        contactId: "contact-1",
        scope: "CONTACT_ADAPTATION",
        signalType: "DRAFT_EDITED",
        sourceKey: "draft:draft-1:edited"
      })
    );
    expect(insertedOutbox).toHaveLength(1);
    expect(insertedOutbox[0]?.eventType).toBe("SEND_DRAFT");
    expect(insertedOutbox[0]?.payloadJson).toEqual({ draftId: "draft-1" });
  });

  it("rejectDraftAtomically blocks subsequent approval and returns REJECTED", async () => {
    const dbNowMs = 1_700_000_100_000;
    let draftStatus = "PENDING_APPROVAL";

    vi.mocked(dbIndex.withTransaction)
      .mockImplementationOnce(async (_url, fn) => {
        const tx = {
          execute: vi.fn(async (sqlObj: unknown) => {
            const rendered = extractSqlStrings(sqlObj);
            if (rendered.includes("clock_timestamp()")) return { rows: [{ now_ms: dbNowMs }] };
            return { rows: [] };
          }),
          select: () => ({
            from: (table: unknown) => {
              const rows =
                table === owners
                  ? [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE" }]
                  : [{ id: "draft-1", ownerId: "owner-1", contactId: "contact-1", status: draftStatus, draftText: "hi" }];
              const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
                where: () => typeof chain;
                for: () => typeof chain;
              };
              chain.where = () => chain;
              chain.for = () => chain;
              return chain;
            }
          }),
          update: () => ({
            set: (vals: Record<string, unknown>) => ({
              where: () => {
                draftStatus = String(vals.status);
                return { returning: async () => [{ id: "draft-1" }] };
              }
            })
          }),
          insert: () => ({
            values: (vals: Record<string, unknown>) => ({
              onConflictDoNothing: () => ({
                returning: async () => [{ id: "notif-1", ...vals }]
              })
            })
          })
        };
        return fn(tx as never);
      })
      .mockImplementationOnce(async (_url, fn) => {
        const tx = {
          execute: vi.fn(async () => ({ rows: [] })),
          select: () => ({
            from: (table: unknown) => {
              const rows =
                table === owners
                  ? [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE" }]
                  : [{ id: "draft-1", ownerId: "owner-1", contactId: "contact-1", status: draftStatus, draftText: "hi" }];
              const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
                where: () => typeof chain;
                for: () => typeof chain;
              };
              chain.where = () => chain;
              chain.for = () => chain;
              return chain;
            }
          }),
          insert: () => ({
            values: () => ({
              onConflictDoNothing: () => ({
                returning: async () => [{ telegramUpdateId: 902 }]
              })
            })
          })
        };
        return fn(tx as never);
      });

    const repo = new DrizzleDraftGenerationRepository("postgres://fake");
    const rejectRes = await repo.rejectDraftAtomically({
      ownerId: "owner-1",
      draftId: "draft-1",
      updateId: 901,
      sourceKey: "draft:draft-1:rejected",
      notification: sampleNotification
    });
    expect(rejectRes).toEqual({ outcome: "REJECTED", notificationId: "notif-1" });

    const approveAfterReject = await repo.approveDraftAtomically({
      ownerId: "owner-1",
      draftId: "draft-1",
      updateId: 902,
      notification: sampleNotification
    });
    expect(approveAfterReject).toEqual({
      outcome: "ALREADY_RESOLVED",
      currentStatus: "REJECTED"
    });
  });

  it("insertSendDraftOutboxOrVerifyTx throws when ON CONFLICT hits a mismatched event", async () => {
    const tx = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => []
          })
        })
      }),
      select: () => ({
        from: () => ({
          where: async () => [
            {
              id: "outbox-other",
              eventType: "CONTACT_MSG",
              replyDraftId: "draft-1",
              ownerId: "owner-1",
              contactId: "contact-1",
              businessConnectionId: "conn-1"
            }
          ]
        })
      })
    };

    await expect(
      insertSendDraftOutboxOrVerifyTx(tx as never, {
        ownerId: "owner-1",
        contactId: "contact-1",
        businessConnectionId: "conn-1",
        replyDraftId: "draft-1"
      })
    ).rejects.toThrow("Conflicting outbox event for draft draft-1");
  });
});

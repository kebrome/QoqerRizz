import { describe, expect, it, vi } from "vitest";
import {
  auditLogs,
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBriefs,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../../src/db/schema.js";

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleDraftGenerationRepository } from "../../src/db/repositories/draft-generation-repo.js";
import { DrizzleContactControlRepository } from "../../src/db/repositories/contact-control-repo.js";
import { DrizzleConversationBriefRepository } from "../../src/db/repositories/brief-repo.js";
import type { LearningSignalRepository } from "../../src/ports/repositories.js";

describe("Phase M1 — Shared Repository Transactions & Isolation", () => {
  it("Mini App draft approval reuses atomic outbox commit without processedUpdates or configNotifications, and is idempotent", async () => {
    let draftStatus = "PENDING_APPROVAL";
    const insertedProcessed: unknown[] = [];
    const insertedNotifs: unknown[] = [];
    const insertedOutbox: unknown[] = [];

    const nowMs = Date.now();
    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [{ now_ms: String(nowMs) }] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) {
              rows = [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE" }];
            } else if (table === replyDrafts) {
              rows = [
                {
                  id: "draft-1",
                  ownerId: "owner-1",
                  contactId: "contact-1",
                  businessConnectionId: "conn-1",
                  status: draftStatus,
                  draftText: "Hey there!"
                }
              ];
            } else if (table === businessConnections) {
              rows = [
                {
                  id: "conn-1",
                  ownerId: "owner-1",
                  status: "ACTIVE",
                  isEnabled: true,
                  assistantEnabled: true,
                  rightsJson: { canReply: true }
                }
              ];
            } else if (table === contacts) {
              rows = [{ id: "contact-1", ownerId: "owner-1", isPaused: false, pausedUntil: null }];
            } else if (table === connectionConversations) {
              rows = [{ lastIncomingCustomerMsgAt: new Date(nowMs - 5000) }];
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
              if (table === replyDrafts && typeof vals.status === "string") {
                draftStatus = vals.status;
              }
              return Object.assign(Promise.resolve([]), {
                returning: async () => [{ id: "draft-1" }]
              });
            }
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === processedUpdates) insertedProcessed.push(vals);
            if (table === configNotifications) insertedNotifs.push(vals);
            if (table === outboxEvents) insertedOutbox.push(vals);
            const row = { id: "outbox-1" };
            return Object.assign(Promise.resolve([row]), {
              onConflictDoNothing: () => ({ returning: async () => [row] }),
              returning: async () => [row]
            });
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository(
      "postgres://user:pass@localhost:5432/db",
      { recordFeedbackTx: vi.fn() } as unknown as LearningSignalRepository
    );

    const first = await repo.approveDraftAtomically({
      ownerId: "owner-1",
      draftId: "draft-1"
    });
    expect(first).toEqual({
      outcome: "APPROVED",
      outboxEventId: "outbox-1",
      notificationId: null
    });
    expect(insertedProcessed).toHaveLength(0);
    expect(insertedNotifs).toHaveLength(0);
    expect(insertedOutbox).toHaveLength(1);

    // Repeated approval is idempotent and never creates a second SEND_DRAFT outbox event
    const second = await repo.approveDraftAtomically({
      ownerId: "owner-1",
      draftId: "draft-1"
    });
    expect(second).toEqual({
      outcome: "ALREADY_RESOLVED",
      currentStatus: "READY_TO_SEND"
    });
    expect(insertedOutbox).toHaveLength(1);
  });

  it("Mini App contact takeover & resume execute without updateId/chatId and skip Bot A notifications", async () => {
    const insertedNotifs: unknown[] = [];
    const insertedAudits: Array<Record<string, unknown>> = [];

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) rows = [{ id: "owner-1", telegramUserId: 1001 }];
            else if (table === businessConnections) {
              rows = [{ id: "conn-1", telegramConnectionId: "tg-conn-1" }];
            } else if (table === contacts) {
              rows = [
                {
                  id: "contact-1",
                  ownerId: "owner-1",
                  displayName: "Alex",
                  username: "alex"
                }
              ];
            }
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              orderBy: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.orderBy = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: () => ({
          set: () => ({
            where: () =>
              Object.assign(Promise.resolve([]), {
                returning: async () => []
              })
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === configNotifications) insertedNotifs.push(vals);
            if (table === auditLogs) insertedAudits.push(vals);
            return Object.assign(Promise.resolve([{ id: "id-1" }]), {
              onConflictDoNothing: () => ({ returning: async () => [{ id: "id-1" }] }),
              returning: async () => [{ id: "id-1" }]
            });
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleContactControlRepository("postgres://user:pass@localhost:5432/db");
    const takeover = await repo.setContactManualTakeoverAtomically({
      ownerId: "owner-1",
      contactId: "contact-1"
    });
    expect(takeover).toEqual({
      outcome: "UPDATED",
      contactId: "contact-1",
      isPaused: true,
      outboxEventIds: [],
      notificationId: null
    });
    expect(insertedNotifs).toHaveLength(0);
    expect(insertedAudits[0]?.action).toBe("CONTACT_MANUAL_TAKEOVER_ACTIVATED");
  });

  it("Contact-scoped Wingman Brief upsert enforces owner isolation, resolves connection via conversation, and fails closed on missing/ambiguous connections", async () => {
    const updatedBriefs: Array<Record<string, unknown>> = [];
    const now = new Date();
    let activeConnsForContact: Array<{ id: string }> = [{ id: "conn-b" }];

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) rows = [{ id: "owner-1", telegramUserId: 1001 }];
            else if (table === contacts) rows = [{ id: "contact-1" }];
            else if (table === connectionConversations) rows = activeConnsForContact;
            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              innerJoin: () => typeof chain;
              where: () => typeof chain;
              limit: () => typeof chain;
              for: () => typeof chain;
            };
            chain.innerJoin = () => chain;
            chain.where = () => chain;
            chain.limit = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: (table: unknown) => ({
          set: (vals: Record<string, unknown>) => ({
            where: () => {
              if (table === conversationBriefs) updatedBriefs.push(vals);
              return Object.assign(Promise.resolve([]), {
                returning: async () => [{ id: "brief-cancelled" }]
              });
            }
          })
        }),
        insert: () => ({
          values: (vals: Record<string, unknown>) => ({
            returning: async () => [
              {
                id: "brief-new",
                ...vals,
                createdAt: now,
                updatedAt: now
              }
            ]
          })
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleConversationBriefRepository("postgres://user:pass@localhost:5432/db");
    const res = await repo.upsertContactBriefAtomically({
      ownerId: "owner-1",
      contactId: "contact-1",
      goal: "Flirt naturally",
      desiredStyle: "Playful",
      backgroundContext: "Met at coffee shop",
      boundaries: "Don't sound desperate"
    });

    expect(res.outcome).toBe("UPSERTED");
    if (res.outcome === "UPSERTED") {
      expect(res.brief.status).toBe("ACTIVE");
      expect(res.brief.contactId).toBe("contact-1");
      expect(res.brief.businessConnectionId).toBe("conn-b");
    }
    expect(updatedBriefs).toHaveLength(1);

    // Missing connection fails closed
    activeConnsForContact = [];
    expect(
      await repo.upsertContactBriefAtomically({
        ownerId: "owner-1",
        contactId: "contact-1",
        goal: "g",
        desiredStyle: "s",
        backgroundContext: "b",
        boundaries: "x"
      })
    ).toEqual({ outcome: "NO_ACTIVE_CONNECTION" });

    // Multiple active connections for same contact fails closed as AMBIGUOUS_CONNECTION
    activeConnsForContact = [{ id: "conn-a" }, { id: "conn-b" }];
    expect(
      await repo.upsertContactBriefAtomically({
        ownerId: "owner-1",
        contactId: "contact-1",
        goal: "g",
        desiredStyle: "s",
        backgroundContext: "b",
        boundaries: "x"
      })
    ).toEqual({ outcome: "AMBIGUOUS_CONNECTION" });

    // Cancellation records cancelledAt equal to updatedAt
    const cancelRes = await repo.cancelBriefByIdAtomically({
      ownerId: "owner-1",
      briefId: "brief-new"
    });
    expect(cancelRes).toEqual({ cancelled: true });
    const cancelUpdate = updatedBriefs[updatedBriefs.length - 1]!;
    expect(cancelUpdate.status).toBe("CANCELLED");
    expect(cancelUpdate.cancelledAt).toBeInstanceOf(Date);
    expect(cancelUpdate.cancelledAt).toEqual(cancelUpdate.updatedAt);
  });

  it("Bot A draft approval path continues inserting processed_updates and config_notifications", async () => {
    const insertedProcessed: unknown[] = [];
    const insertedNotifs: unknown[] = [];
    const nowMs = Date.now();

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [{ now_ms: String(nowMs) }] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === owners) rows = [{ id: "owner-1", telegramUserId: 1001, status: "ACTIVE" }];
            else if (table === replyDrafts) {
              rows = [
                {
                  id: "draft-1",
                  ownerId: "owner-1",
                  contactId: "contact-1",
                  businessConnectionId: "conn-1",
                  status: "PENDING_APPROVAL",
                  draftText: "Hey!"
                }
              ];
            } else if (table === businessConnections) {
              rows = [
                {
                  id: "conn-1",
                  ownerId: "owner-1",
                  status: "ACTIVE",
                  isEnabled: true,
                  assistantEnabled: true,
                  rightsJson: { canReply: true }
                }
              ];
            } else if (table === contacts) {
              rows = [{ id: "contact-1", ownerId: "owner-1", isPaused: false, pausedUntil: null }];
            } else if (table === connectionConversations) {
              rows = [{ lastIncomingCustomerMsgAt: new Date(nowMs - 5000) }];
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
            where: () =>
              Object.assign(Promise.resolve([]), {
                returning: async () => [{ id: "draft-1" }]
              })
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === processedUpdates) insertedProcessed.push(vals);
            if (table === configNotifications) insertedNotifs.push(vals);
            const row = { id: "id-1" };
            return Object.assign(Promise.resolve([row]), {
              onConflictDoNothing: () => ({ returning: async () => [row] }),
              returning: async () => [row]
            });
          }
        })
      };
      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository(
      "postgres://user:pass@localhost:5432/db",
      { recordFeedbackTx: vi.fn() } as unknown as LearningSignalRepository
    );
    const botARes = await repo.approveDraftAtomically({
      updateId: 777,
      ownerId: "owner-1",
      draftId: "draft-1",
      notification: {
        chatId: 1001,
        idempotencyKey: "cfg:777:APPROVE",
        kind: "EDIT_MESSAGE",
        targetTelegramMessageId: 50,
        payloadJson: { text: "Approved" }
      }
    });

    expect(botARes).toEqual({
      outcome: "APPROVED",
      outboxEventId: "id-1",
      notificationId: "id-1"
    });
    expect(insertedProcessed).toHaveLength(1);
    expect(insertedNotifs).toHaveLength(1);
  });
});

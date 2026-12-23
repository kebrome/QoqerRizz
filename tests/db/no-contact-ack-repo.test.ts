import { describe, expect, it, vi } from "vitest";
import {
  auditLogs,
  businessConnections,
  connectionConversations,
  contacts,
  conversationBursts,
  messages,
  owners,
  replyDrafts
} from "../../src/db/schema.js";

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleDraftGenerationRepository } from "../../src/db/repositories/draft-generation-repo.js";
import { DrizzleDraftSendRepository } from "../../src/db/repositories/draft-send-repo.js";
import { outboxEvents } from "../../src/db/schema.js";
import type { LearningSignalRepository } from "../../src/ports/repositories.js";

describe("No-Contact Acknowledgement — Repository Transaction Boundary", () => {
  it("7. commitBurstDraftAtomically atomically suppresses a second EXPLICIT_NO_CONTACT RESPECTFUL_EXIT acknowledgement", async () => {
    const insertedDrafts: Array<Record<string, unknown>> = [];
    const insertedAudits: Array<Record<string, unknown>> = [];

    let replyDraftSelectCount = 0;
    const nowMs = Date.now();
    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [{ now_ms: String(nowMs) }] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === conversationBursts) {
              rows = [
                {
                  id: "burst-1",
                  ownerId: "owner-1",
                  businessConnectionId: "conn-1",
                  contactId: "contact-1",
                  status: "PROCESSING",
                  generation: 1,
                  processingLeaseToken: "lease-1",
                  processingLeaseUntil: new Date(nowMs + 60_000)
                }
              ];
            } else if (table === owners) {
              rows = [
                {
                  id: "owner-1",
                  status: "ACTIVE",
                  consentedAt: new Date(1000),
                  replyMode: "APPROVAL",
                  uncertaintyThreshold: 0.65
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
              rows = [
                {
                  id: "contact-1",
                  ownerId: "owner-1",
                  isPaused: false,
                  pausedUntil: null
                }
              ];
            } else if (table === connectionConversations) {
              rows = [{ lastIncomingCustomerMsgAt: new Date(nowMs - 5000) }];
            } else if (table === replyDrafts) {
              replyDraftSelectCount += 1;
              rows =
                replyDraftSelectCount === 1
                  ? [{ id: "existing-ack", createdAt: new Date(nowMs - 10_000) }]
                  : [];
            } else if (table === messages) {
              rows = [];
            }

            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              orderBy: () => typeof chain;
              limit: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.orderBy = () => chain;
            chain.limit = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: () => ({
          set: () => ({
            where: async () => []
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === replyDrafts) insertedDrafts.push(vals);
            if (table === auditLogs) insertedAudits.push(vals);
            return Object.assign(Promise.resolve([{ id: "id-1" }]), {
              returning: async () => [{ id: "id-1" }]
            });
          }
        })
      };

      return fn(tx as never);
    });

    const repo = new DrizzleDraftGenerationRepository(
      "postgres://user:pass@localhost:5432/db",
      {} as LearningSignalRepository
    );

    const res = await repo.commitBurstDraftAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      shouldReply: true,
      triggerMessageIds: ["m-1"],
      replyToTelegramMsgId: 101,
      analysisJson: {
        boundaryAssessment: "EXPLICIT_NO_CONTACT",
        conversationalMove: "RESPECTFUL_EXIT",
        uncertaintyScore: 0.15
      },
      draftText: "Sorry again, I'll stop.",
      uncertaintyScore: 0.15
    });

    expect(res).toEqual({ outcome: "SKIPPED_NO_REPLY" });
    expect(insertedDrafts).toHaveLength(0);
    expect(insertedAudits[0]?.action).toBe("BURST_SKIPPED_NO_REPLY");
  });

  it("queues first EXPLICIT_NO_CONTACT RESPECTFUL_EXIT for AUTO send even when owner is in APPROVAL mode, and authorizes it at send time", async () => {
    const insertedDrafts: Array<Record<string, unknown>> = [];
    const insertedOutbox: Array<Record<string, unknown>> = [];
    const nowMs = Date.now();

    vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [{ now_ms: String(nowMs) }] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === conversationBursts) {
              rows = [
                {
                  id: "burst-1",
                  ownerId: "owner-1",
                  businessConnectionId: "conn-1",
                  contactId: "contact-1",
                  status: "PROCESSING",
                  generation: 1,
                  processingLeaseToken: "lease-1",
                  processingLeaseUntil: new Date(nowMs + 60_000)
                }
              ];
            } else if (table === owners) {
              rows = [
                {
                  id: "owner-1",
                  status: "ACTIVE",
                  consentedAt: new Date(1000),
                  replyMode: "APPROVAL",
                  uncertaintyThreshold: 0.65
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
                  assistantEnabled: true,
                  rightsJson: { canReply: true }
                }
              ];
            } else if (table === contacts) {
              rows = [
                {
                  id: "contact-1",
                  ownerId: "owner-1",
                  telegramChatId: 555,
                  isPaused: false,
                  pausedUntil: null
                }
              ];
            } else if (table === connectionConversations) {
              rows = [{ lastIncomingCustomerMsgAt: new Date(nowMs - 5000) }];
            } else if (table === replyDrafts) {
              // No prior active/sent ack exists
              rows = [];
            }

            const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
              where: () => typeof chain;
              orderBy: () => typeof chain;
              limit: () => typeof chain;
              for: () => typeof chain;
            };
            chain.where = () => chain;
            chain.orderBy = () => chain;
            chain.limit = () => chain;
            chain.for = () => chain;
            return chain;
          }
        }),
        update: () => ({
          set: () => ({
            where: async () => []
          })
        }),
        insert: (table: unknown) => ({
          values: (vals: Record<string, unknown>) => {
            if (table === replyDrafts) insertedDrafts.push(vals);
            if (table === outboxEvents) insertedOutbox.push(vals);
            return Object.assign(Promise.resolve([{ id: "id-1" }]), {
              onConflictDoNothing: () => ({
                returning: async () => [{ id: "id-1" }]
              }),
              returning: async () => [{ id: "id-1" }]
            });
          }
        })
      };

      return fn(tx as never);
    });

    const genRepo = new DrizzleDraftGenerationRepository(
      "postgres://user:pass@localhost:5432/db",
      {} as LearningSignalRepository
    );

    const commitRes = await genRepo.commitBurstDraftAtomically({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      shouldReply: true,
      triggerMessageIds: ["m-1"],
      replyToTelegramMsgId: 101,
      analysisJson: {
        boundaryAssessment: "EXPLICIT_NO_CONTACT",
        conversationalMove: "RESPECTFUL_EXIT",
        uncertaintyScore: 0.15
      },
      draftText: "I understand. Sorry if I made you uncomfortable. I'll respect that.",
      uncertaintyScore: 0.15
    });

    expect(commitRes).toEqual({
      outcome: "AUTO_SEND_QUEUED",
      draftId: "id-1",
      outboxEventId: "id-1"
    });
    expect(insertedDrafts[0]?.originMode).toBe("AUTO");
    expect(insertedDrafts[0]?.status).toBe("READY_TO_SEND");
    expect(insertedOutbox).toHaveLength(1);

    // Verify final send authorization also authorizes this narrow one-time exception
    vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
      const tx = {
        execute: vi.fn(async () => ({ rows: [{ now_ms: String(nowMs) }] })),
        select: () => ({
          from: (table: unknown) => {
            let rows: unknown[] = [];
            if (table === outboxEvents) {
              rows = [
                {
                  id: "outbox-1",
                  replyDraftId: "id-1",
                  status: "PENDING",
                  leaseToken: "outbox-lease-1",
                  leaseUntil: new Date(nowMs + 60_000)
                }
              ];
            } else if (table === replyDrafts) {
              rows = [
                {
                  id: "id-1",
                  ownerId: "owner-1",
                  contactId: "contact-1",
                  businessConnectionId: "conn-1",
                  originMode: "AUTO",
                  status: "READY_TO_SEND",
                  draftText: "I understand. Sorry if I made you uncomfortable. I'll respect that.",
                  replyToTelegramMsgId: 101,
                  analysisJson: {
                    boundaryAssessment: "EXPLICIT_NO_CONTACT",
                    conversationalMove: "RESPECTFUL_EXIT"
                  }
                }
              ];
            } else if (table === owners) {
              rows = [{ id: "owner-1", status: "ACTIVE", replyMode: "APPROVAL" }];
            } else if (table === businessConnections) {
              rows = [
                {
                  id: "conn-1",
                  telegramConnectionId: "tg-conn-1",
                  status: "ACTIVE",
                  isEnabled: true,
                  assistantEnabled: true,
                  rightsJson: { canReply: true }
                }
              ];
            } else if (table === contacts) {
              rows = [
                {
                  id: "contact-1",
                  telegramChatId: 555,
                  isPaused: false,
                  pausedUntil: null
                }
              ];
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
            where: () => ({
              returning: async () => [{ id: "id-1" }]
            })
          })
        })
      };
      return fn(tx as never);
    });

    const sendRepo = new DrizzleDraftSendRepository(
      "postgres://user:pass@localhost:5432/db"
    );
    const authRes = await sendRepo.authorizeDraftSendAtomically({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "outbox-lease-1",
      draftId: "id-1",
      sendLeaseToken: "send-lease-1",
      leaseDurationSec: 60
    });
    expect(authRes.outcome).toBe("AUTHORIZED");
  });

  it("hasNoContactAcknowledgementSent returns false after OWNER_MANUAL or SENT CLEAR_POST_NO_CONTACT_REENGAGEMENT", async () => {
    const mockDb = {
      select: () => ({
        from: (table: unknown) => {
          let rows: unknown[] = [];
          if (table === replyDrafts) {
            rows = [{ id: "old-ack", createdAt: new Date(1000) }];
          } else if (table === messages) {
            rows = [{ id: "later-owner-manual" }];
          }
          const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
            where: () => typeof chain;
            orderBy: () => typeof chain;
            limit: () => typeof chain;
          };
          chain.where = () => chain;
          chain.orderBy = () => chain;
          chain.limit = () => chain;
          return chain;
        }
      })
    };
    vi.mocked(dbIndex.createHttpDb).mockReturnValueOnce(mockDb as never);

    const genRepo = new DrizzleDraftGenerationRepository(
      "postgres://user:pass@localhost:5432/db",
      {} as LearningSignalRepository
    );
    const hasAck = await genRepo.hasNoContactAcknowledgementSent({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1"
    });
    expect(hasAck).toBe(false);
  });
});

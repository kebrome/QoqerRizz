import { describe, expect, it, vi } from "vitest";
import {
  auditLogs,
  businessConnections,
  connectionConversations,
  contacts,
  conversationBursts,
  messages,
  outboxEvents,
  owners,
  processedUpdates,
  replyDrafts
} from "../../src/db/schema.js";
import type { TelegramMessage } from "../../src/telegram/schemas.js";

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleIngestRepository } from "../../src/db/repositories/ingest-repo.js";

function setupIngestMock(overrides?: {
  canReadMessages?: boolean;
  isEnabled?: boolean;
  assistantEnabled?: boolean;
  isPaused?: boolean;
  deduplicated?: boolean;
}) {
  const connectionRow = {
    id: "conn-1",
    ownerId: "owner-1",
    telegramConnectionId: "tg-conn-1",
    telegramUserId: 1001,
    userChatId: 1001,
    isEnabled: overrides?.isEnabled ?? true,
    rightsJson: {
      canReply: true,
      canReadMessages: overrides?.canReadMessages ?? true,
      canDeleteSentMessages: false,
      canDeleteAllMessages: false
    },
    status: "ACTIVE",
    assistantEnabled: overrides?.assistantEnabled ?? true,
    needsReactivation: false,
    lastConnectionUpdateId: 10,
    connectedAt: new Date(1000),
    updatedAt: new Date(1000)
  };

  const ownerRow = {
    id: "owner-1",
    telegramUserId: 1001,
    configChatId: 1001,
    username: "owner_user",
    displayName: "Owner",
    status: "ACTIVE" as const,
    isPaused: false,
    onboardingStep: "COMPLETED" as const,
    consentRecordedAt: new Date(1000),
    consentPolicyVersion: "v1",
    uncertaintyThreshold: 0.35,
    burstWindowSec: 6,
    maxWaitSec: 45,
    urgentKeywords: [],
    createdAt: new Date(1000),
    updatedAt: new Date(1000)
  };

  vi.mocked(dbIndex.withTransaction).mockImplementation(async (_url, fn) => {
    const tx = {
      execute: vi.fn(async () => ({ rows: [] })),
      select: () => ({
        from: (table: unknown) => {
          let rows: unknown[] = [];
          if (table === businessConnections) rows = [connectionRow];
          else if (table === owners) rows = [ownerRow];
          else if (table === replyDrafts) rows = [];
          else if (table === conversationBursts) rows = [];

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
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => {
          const rowWithId = {
            id: `row-${Math.random().toString(36).slice(2, 8)}`,
            generation: 1,
            scheduledReplyAt: new Date(),
            ...vals
          };
          const chain = Promise.resolve([rowWithId]) as unknown as Promise<unknown[]> & {
            onConflictDoNothing: () => typeof chain;
            onConflictDoUpdate: () => typeof chain;
            returning: () => Promise<unknown[]>;
          };
          chain.onConflictDoNothing = () => chain;
          chain.onConflictDoUpdate = () => chain;
          chain.returning = async () => {
            if (table === processedUpdates) {
              return overrides?.deduplicated
                ? []
                : [{ telegramUpdateId: vals.telegramUpdateId }];
            }
            if (table === contacts) {
              return [
                {
                  id: "contact-1",
                  isPaused: overrides?.isPaused ?? false,
                  pausedUntil: null
                }
              ];
            }
            if (table === messages) return [{ id: "msg-1" }];
            if (table === conversationBursts) return [{ id: "burst-1", generation: 1 }];
            if (table === outboxEvents) return [{ id: "outbox-1" }];
            if (table === auditLogs || table === connectionConversations) return [rowWithId];
            return [rowWithId];
          };
          return chain;
        }
      }),
      update: () => ({
        set: () => ({
          where: () => {
            const chain = Promise.resolve([]) as unknown as Promise<unknown[]> & {
              returning: () => Promise<unknown[]>;
            };
            chain.returning = async () => [];
            return chain;
          }
        })
      })
    };

    return fn(tx as never);
  });
}

function makeContactMessage(overrides?: Partial<TelegramMessage>): TelegramMessage {
  return {
    message_id: 777,
    date: 1700000000,
    business_connection_id: "tg-conn-1",
    chat: { id: 555666, type: "private", first_name: "Alex" },
    from: { id: 555666, is_bot: false, first_name: "Alex" },
    text: "Hey there!",
    ...overrides
  };
}

describe("Read Receipts Phase 2 — Ingestion eligibility", () => {
  const repo = new DrizzleIngestRepository("postgres://user:pass@localhost:5432/db");

  it("populates readReceipt for eligible CONTACT text message when canReadMessages=true", async () => {
    setupIngestMock({ canReadMessages: true });
    const res = await repo.ingestBusinessMessageAtomically({
      updateId: 100,
      businessBotId: 999000,
      message: makeContactMessage()
    });
    expect(res.eligible).toBe(true);
    expect(res.readReceipt).toEqual({
      businessConnectionId: "tg-conn-1",
      chatId: 555666,
      messageId: 777
    });
  });

  it("returns readReceipt=null when canReadMessages=false", async () => {
    setupIngestMock({ canReadMessages: false });
    const res = await repo.ingestBusinessMessageAtomically({
      updateId: 101,
      businessBotId: 999000,
      message: makeContactMessage()
    });
    expect(res.eligible).toBe(true);
    expect(res.readReceipt ?? null).toBeNull();
  });

  it("returns readReceipt=null on duplicate update", async () => {
    setupIngestMock({ deduplicated: true });
    const res = await repo.ingestBusinessMessageAtomically({
      updateId: 102,
      businessBotId: 999000,
      message: makeContactMessage()
    });
    expect(res.deduplicated).toBe(true);
    expect(res.readReceipt ?? null).toBeNull();
  });

  it("returns readReceipt=null for OWNER_MANUAL, BOT_AUTO, and AMBIGUOUS", async () => {
    setupIngestMock({ canReadMessages: true });
    const ownerMsg = await repo.ingestBusinessMessageAtomically({
      updateId: 103,
      businessBotId: 999000,
      message: makeContactMessage({
        from: { id: 1001, is_bot: false, first_name: "Owner" }
      })
    });
    expect(ownerMsg.readReceipt ?? null).toBeNull();

    const botMsg = await repo.ingestBusinessMessageAtomically({
      updateId: 104,
      businessBotId: 999000,
      message: makeContactMessage({
        from: { id: 999000, is_bot: true, first_name: "Qoqer" }
      })
    });
    expect(botMsg.readReceipt ?? null).toBeNull();

    const ambiguousMsg = await repo.ingestBusinessMessageAtomically({
      updateId: 105,
      businessBotId: 999000,
      message: makeContactMessage({ from: undefined })
    });
    expect(ambiguousMsg.readReceipt ?? null).toBeNull();
  });

  it("returns readReceipt=null for manual takeover, disabled connection, and unsupported media", async () => {
    setupIngestMock({ canReadMessages: true, isPaused: true });
    const pausedRes = await repo.ingestBusinessMessageAtomically({
      updateId: 106,
      businessBotId: 999000,
      message: makeContactMessage()
    });
    expect(pausedRes.suppressed).toBe(true);
    expect(pausedRes.readReceipt ?? null).toBeNull();

    setupIngestMock({ canReadMessages: true, isEnabled: false });
    const disabledRes = await repo.ingestBusinessMessageAtomically({
      updateId: 107,
      businessBotId: 999000,
      message: makeContactMessage()
    });
    expect(disabledRes.eligible).toBe(false);
    expect(disabledRes.readReceipt ?? null).toBeNull();

    setupIngestMock({ canReadMessages: true });
    const mediaRes = await repo.ingestBusinessMessageAtomically({
      updateId: 108,
      businessBotId: 999000,
      message: makeContactMessage({ text: undefined, photo: [{ file_id: "p1" }] })
    });
    expect(mediaRes.eligible).toBe(false);
    expect(mediaRes.readReceipt ?? null).toBeNull();
  });
});

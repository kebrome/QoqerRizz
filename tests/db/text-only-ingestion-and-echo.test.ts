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

function createInMemoryIngestMock() {
  const insertedAuditLogs: Array<Record<string, unknown>> = [];
  const insertedMessages: Array<Record<string, unknown>> = [];
  const insertedBursts: Array<Record<string, unknown>> = [];
  const insertedOutbox: Array<Record<string, unknown>> = [];

  const connectionRow = {
    id: "conn-1",
    ownerId: "owner-1",
    telegramConnectionId: "tg-conn-1",
    telegramUserId: 1001,
    userChatId: 1001,
    isEnabled: true,
    rightsJson: {
      canReply: true,
      canReadMessages: true,
      canDeleteSentMessages: false,
      canDeleteAllMessages: false
    },
    status: "ACTIVE",
    assistantEnabled: true,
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
          if (table === auditLogs) insertedAuditLogs.push(vals);
          else if (table === messages) insertedMessages.push(vals);
          else if (table === conversationBursts) insertedBursts.push(rowWithId);
          else if (table === outboxEvents) insertedOutbox.push(rowWithId);

          const chain = Promise.resolve([rowWithId]) as unknown as Promise<unknown[]> & {
            onConflictDoNothing: () => typeof chain;
            onConflictDoUpdate: () => typeof chain;
            returning: () => Promise<unknown[]>;
          };
          chain.onConflictDoNothing = () => chain;
          chain.onConflictDoUpdate = () => chain;
          chain.returning = async () => {
            if (table === processedUpdates) return [{ telegramUpdateId: vals.telegramUpdateId }];
            if (table === contacts) {
              return [{ id: "contact-1", isBlocked: false, isAutoReplyEnabled: true }];
            }
            if (table === connectionConversations) return [{ id: "conv-1" }];
            return [rowWithId];
          };
          return chain;
        }
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => []
          })
        })
      })
    };
    return fn(tx as never);
  });

  return {
    insertedAuditLogs,
    insertedMessages,
    insertedBursts,
    insertedOutbox
  };
}

function baseMessage(overrides: Partial<TelegramMessage> = {}): TelegramMessage {
  return {
    message_id: 500,
    date: 1_700_000_000,
    business_connection_id: "tg-conn-1",
    chat: {
      id: 2002,
      type: "private",
      first_name: "Alex"
    },
    from: {
      id: 2002,
      is_bot: false,
      first_name: "Alex"
    },
    ...overrides
  };
}

describe("Text-only ingestion and BOT_AUTO echo protection (Milestone 3A)", () => {
  const repo = new DrizzleIngestRepository("postgres://fake");

  const nonTextCases: Array<{ label: string; overrides: Partial<TelegramMessage> }> = [
    { label: "photo without caption", overrides: { photo: [{ file_id: "p1" }] } },
    { label: "photo with caption", overrides: { photo: [{ file_id: "p1" }], caption: "look at this" } },
    { label: "voice", overrides: { voice: { file_id: "v1" } } },
    { label: "audio", overrides: { audio: { file_id: "a1" } } },
    { label: "video", overrides: { video: { file_id: "vid1" } } },
    { label: "video_note", overrides: { video_note: { file_id: "vn1" } } },
    { label: "animation", overrides: { animation: { file_id: "an1" } } },
    { label: "sticker", overrides: { sticker: { file_id: "st1" } } },
    { label: "document", overrides: { document: { file_id: "doc1" } } },
    { label: "empty text", overrides: { text: "" } },
    { label: "whitespace-only text", overrides: { text: "   \n\t  " } }
  ];

  it.each(nonTextCases)(
    "ignores $label without creating messages, conversation bursts, or CONTACT_MSG outbox events",
    async ({ overrides }) => {
      const store = createInMemoryIngestMock();

      const result = await repo.ingestBusinessMessageAtomically({
        updateId: 101,
        businessBotId: 999999,
        message: baseMessage(overrides)
      });

      expect(result.eligible).toBe(false);
      expect(result.outboxEventId).toBeNull();
      expect(store.insertedBursts).toHaveLength(0);
      expect(store.insertedOutbox).toHaveLength(0);
      expect(store.insertedAuditLogs).toHaveLength(1);
      expect(store.insertedAuditLogs[0]?.action).toBe("UNSUPPORTED_NON_TEXT_MESSAGE_IGNORED");
      if ("caption" in overrides) {
        expect(store.insertedMessages[0]?.text ?? null).toBeNull();
      }
    }
  );

  it("ingests non-empty text from contact and schedules conversation burst + CONTACT_MSG outbox event", async () => {
    const store = createInMemoryIngestMock();

    const result = await repo.ingestBusinessMessageAtomically({
      updateId: 102,
      businessBotId: 999999,
      message: baseMessage({ text: "hey what are you up to tonight?" })
    });

    expect(result.eligible).toBe(true);
    expect(result.outboxEventId).toBeTruthy();
    expect(store.insertedMessages).toHaveLength(1);
    expect(store.insertedBursts).toHaveLength(1);
    expect(store.insertedOutbox).toHaveLength(1);
    expect(store.insertedOutbox[0]?.eventType).toBe("CONTACT_MSG");
  });

  it("never schedules a burst or CONTACT_MSG outbox event for BOT_AUTO outgoing echo", async () => {
    const store = createInMemoryIngestMock();

    const result = await repo.ingestBusinessMessageAtomically({
      updateId: 103,
      businessBotId: 999999,
      message: baseMessage({
        from: {
          id: 999999,
          is_bot: true,
          first_name: "QoqerRizzBot"
        },
        sender_business_bot: {
          id: 999999,
          is_bot: true,
          first_name: "QoqerRizzBot"
        },
        text: "haha yeah for sure"
      })
    });

    expect(result.eligible).toBe(false);
    expect(result.outboxEventId).toBeNull();
    expect(store.insertedMessages).toHaveLength(1);
    expect(store.insertedMessages[0]?.senderRole).toBe("BOT_AUTO");
    expect(store.insertedBursts).toHaveLength(0);
    expect(store.insertedOutbox).toHaveLength(0);
  });
});

import { describe, expect, it, vi } from "vitest";
import { DeferredBurstScheduler } from "../../src/adapters/deferred-burst-scheduler.js";
import { OutboxDispatcher } from "../../src/application/outbox-dispatcher.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import type { IngestRepository, OutboxRepository } from "../../src/ports/repositories.js";
import { handleBusinessBotWebhook } from "../../src/worker/webhooks.js";

const testEnv = parseWorkerEnv({
  APP_ENV: "development",
  SYNTHETIC_DATA_ONLY: "true",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/qoqer_rizz",
  CONFIG_BOT_TOKEN: "1001:tokenA",
  CONFIG_BOT_WEBHOOK_SECRET: "secret-a-at-least-16-chars",
  BUSINESS_BOT_TOKEN: "1002:tokenB",
  BUSINESS_BOT_WEBHOOK_SECRET: "secret-b-at-least-16-chars",
  BUSINESS_BOT_ID: "1002",
  AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "test-synthetic-key"
});

function createIngestStub(): IngestRepository {
  return {
    recordConfigUpdateAtomically: vi.fn(async () => ({ deduplicated: false })),
    ingestBusinessConnectionAtomically: vi.fn(async () => ({
      deduplicated: false,
      stale: false,
      suppressed: false,
      reactivationNotificationId: null,
      outboxEventId: "11111111-1111-1111-1111-111111111111",
      connectionId: "conn-1"
    })),
    ingestBusinessMessageAtomically: vi.fn(async () => ({
      deduplicated: false,
      staged: false,
      suppressed: false,
      eligible: true,
      outboxEventId: "22222222-2222-2222-2222-222222222222",
      reconciledDraftId: null
    })),
    ingestEditedBusinessMessageAtomically: vi.fn(async () => ({
      deduplicated: false,
      staged: false,
      suppressed: false,
      updatedCount: 1,
      queuedMutationCount: 0
    })),
    ingestDeletedBusinessMessagesAtomically: vi.fn(async () => ({
      deduplicated: false,
      staged: false,
      suppressed: false,
      updatedCount: 2,
      queuedMutationCount: 0
    })),
    replayPendingBatchForConnection: vi.fn(async () => ({
      replayedCount: 0,
      lostLease: false
    })),
    findUnreplayedConnectionIds: vi.fn(async () => []),
    purgeExpiredStagingRows: vi.fn(async () => ({
      deletedPendingMessages: 0,
      deletedPendingMutations: 0,
      deletedPendingReactivations: 0
    }))
  };
}

describe("handleBusinessBotWebhook routing", () => {
  it("dispatches outbox event via waitUntil for new business_connection", async () => {
    const ingestRepo = createIngestStub();
    const outboxDispatcher = new OutboxDispatcher(
      {} as OutboxRepository,
      new DeferredBurstScheduler()
    );
    const dispatchSpy = vi
      .spyOn(outboxDispatcher, "dispatchWithQueueFallback")
      .mockResolvedValue("DELIVERED");
    const waitUntil = vi.fn();

    const req = new Request("https://example.com/webhooks/business-bot", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": testEnv.BUSINESS_BOT_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        update_id: 101,
        business_connection: {
          id: "tg-conn-1",
          user: { id: 555, first_name: "Alice" },
          user_chat_id: 555,
          date: 1700000000,
          is_enabled: true,
          rights: { can_reply: true }
        }
      })
    });

    const res = await handleBusinessBotWebhook(req, {
      env: testEnv,
      ingestRepo,
      outboxDispatcher,
      waitUntil
    });

    expect(res.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(dispatchSpy).toHaveBeenCalledWith(
      "11111111-1111-1111-1111-111111111111"
    );
  });

  it("does not trigger outbox dispatch for stale or duplicate business_connection updates", async () => {
    const ingestRepo = createIngestStub();
    vi.mocked(ingestRepo.ingestBusinessConnectionAtomically).mockResolvedValueOnce({
      deduplicated: false,
      stale: true,
      suppressed: false,
      reactivationNotificationId: null,
      outboxEventId: null,
      connectionId: "conn-1"
    });

    const outboxDispatcher = new OutboxDispatcher(
      {} as OutboxRepository,
      new DeferredBurstScheduler()
    );
    const waitUntil = vi.fn();

    const req = new Request("https://example.com/webhooks/business-bot", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": testEnv.BUSINESS_BOT_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        update_id: 100,
        business_connection: {
          id: "tg-conn-1",
          user: { id: 555, first_name: "Alice" },
          user_chat_id: 555,
          date: 1700000000,
          is_enabled: true
        }
      })
    });

    const res = await handleBusinessBotWebhook(req, {
      env: testEnv,
      ingestRepo,
      outboxDispatcher,
      waitUntil
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      type: "business_connection",
      deduplicated: false,
      stale: true,
      suppressed: false
    });
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("stages unlinked business_message without dispatching outbox", async () => {
    const ingestRepo = createIngestStub();
    vi.mocked(ingestRepo.ingestBusinessMessageAtomically).mockResolvedValueOnce({
      deduplicated: false,
      staged: true,
      suppressed: false,
      eligible: false,
      outboxEventId: null,
      reconciledDraftId: null
    });

    const outboxDispatcher = new OutboxDispatcher(
      {} as OutboxRepository,
      new DeferredBurstScheduler()
    );
    const waitUntil = vi.fn();

    const req = new Request("https://example.com/webhooks/business-bot", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": testEnv.BUSINESS_BOT_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        update_id: 200,
        business_message: {
          message_id: 10,
          from: { id: 777, is_bot: false, first_name: "Bob" },
          chat: { id: 777, type: "private" },
          date: 1700000010,
          text: "Hello before onboarding",
          business_connection_id: "tg-conn-1"
        }
      })
    });

    const res = await handleBusinessBotWebhook(req, {
      env: testEnv,
      ingestRepo,
      outboxDispatcher,
      waitUntil
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      type: "business_message",
      staged: true,
      eligible: false
    });
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it("handles edited_business_message and multi-ID deleted_business_messages", async () => {
    const ingestRepo = createIngestStub();
    const outboxDispatcher = new OutboxDispatcher(
      {} as OutboxRepository,
      new DeferredBurstScheduler()
    );

    const editReq = new Request("https://example.com/webhooks/business-bot", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": testEnv.BUSINESS_BOT_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        update_id: 301,
        edited_business_message: {
          message_id: 10,
          chat: { id: 777, type: "private" },
          date: 1700000010,
          edit_date: 1700000020,
          text: "Edited text",
          business_connection_id: "tg-conn-1"
        }
      })
    });

    const editRes = await handleBusinessBotWebhook(editReq, {
      env: testEnv,
      ingestRepo,
      outboxDispatcher,
      waitUntil: vi.fn()
    });
    expect(editRes.status).toBe(200);

    const deleteReq = new Request("https://example.com/webhooks/business-bot", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": testEnv.BUSINESS_BOT_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        update_id: 302,
        deleted_business_messages: {
          business_connection_id: "tg-conn-1",
          chat: { id: 777, type: "private" },
          message_ids: [10, 11, 12]
        }
      })
    });

    const deleteRes = await handleBusinessBotWebhook(deleteReq, {
      env: testEnv,
      ingestRepo,
      outboxDispatcher,
      waitUntil: vi.fn()
    });
    expect(deleteRes.status).toBe(200);
    expect(
      ingestRepo.ingestDeletedBusinessMessagesAtomically
    ).toHaveBeenCalledWith({
      updateId: 302,
      deleted: {
        business_connection_id: "tg-conn-1",
        chat: { id: 777, type: "private" },
        message_ids: [10, 11, 12]
      }
    });
  });
});

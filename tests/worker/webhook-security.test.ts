import { describe, expect, it, vi } from "vitest";
import { parseWorkerEnv } from "../../src/config/env.js";
import { OutboxDispatcher } from "../../src/application/outbox-dispatcher.js";
import { DeferredBurstScheduler } from "../../src/adapters/deferred-burst-scheduler.js";
import type { IngestRepository, OutboxRepository } from "../../src/ports/repositories.js";
import { verifyTelegramWebhookSecret } from "../../src/worker/security.js";
import {
  handleBusinessBotWebhook,
  handleConfigBotWebhook
} from "../../src/worker/webhooks.js";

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

function createMockIngestRepo(): IngestRepository {
  return {
    recordConfigUpdateAtomically: vi.fn(async () => ({ deduplicated: false })),
    ingestBusinessConnectionAtomically: vi.fn(async () => ({
      deduplicated: false,
      stale: false,
      suppressed: false,
      reactivationNotificationId: null,
      outboxEventId: null,
      connectionId: "conn-1"
    })),
    ingestBusinessMessageAtomically: vi.fn(async () => ({
      deduplicated: false,
      staged: false,
      suppressed: false,
      eligible: true,
      outboxEventId: null,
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

describe("verifyTelegramWebhookSecret", () => {
  it("accepts matching secret and rejects missing/mismatched secrets", () => {
    expect(
      verifyTelegramWebhookSecret("secret-a-at-least-16-chars", "secret-a-at-least-16-chars")
    ).toBe(true);
    expect(verifyTelegramWebhookSecret(null, "secret-a-at-least-16-chars")).toBe(false);
    expect(verifyTelegramWebhookSecret("short", "secret-a-at-least-16-chars")).toBe(false);
    expect(
      verifyTelegramWebhookSecret("secret-b-at-least-16-chars", "secret-a-at-least-16-chars")
    ).toBe(false);
  });
});

describe("Webhook handlers authentication & validation", () => {
  it("returns 401 on Bot A webhook when secret header is missing or invalid", async () => {
    const ingestRepo = createMockIngestRepo();
    const req = new Request("https://example.com/webhooks/config-bot", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
      body: JSON.stringify({ update_id: 1 })
    });

    const res = await handleConfigBotWebhook(req, { env: testEnv, ingestRepo });
    expect(res.status).toBe(401);
  });

  it("returns 200 and deduplicates Bot A updates", async () => {
    const ingestRepo = createMockIngestRepo();
    vi.mocked(ingestRepo.recordConfigUpdateAtomically).mockResolvedValueOnce({
      deduplicated: true
    });

    const req = new Request("https://example.com/webhooks/config-bot", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": testEnv.CONFIG_BOT_WEBHOOK_SECRET
      },
      body: JSON.stringify({ update_id: 42 })
    });

    const res = await handleConfigBotWebhook(req, { env: testEnv, ingestRepo });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      bot: "CONFIG",
      deduplicated: true
    });
  });

  it("returns 401 on Bot B webhook when secret is invalid", async () => {
    const ingestRepo = createMockIngestRepo();
    const dispatcher = new OutboxDispatcher(
      {} as OutboxRepository,
      new DeferredBurstScheduler()
    );
    const req = new Request("https://example.com/webhooks/business-bot", {
      method: "POST",
      body: JSON.stringify({ update_id: 1 })
    });

    const res = await handleBusinessBotWebhook(req, {
      env: testEnv,
      ingestRepo,
      outboxDispatcher: dispatcher,
      waitUntil: vi.fn()
    });
    expect(res.status).toBe(401);
  });
});

import { describe, expect, it, vi } from "vitest";
import { TelegramFetchGateway } from "../../src/adapters/telegram-fetch-gateway.js";
import { handleBusinessBotWebhook } from "../../src/worker/webhooks.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import type { IngestMessageResult, IngestRepository } from "../../src/ports/repositories.js";
import type { OutboxDispatcher } from "../../src/application/outbox-dispatcher.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

const TEST_ENV = parseWorkerEnv({
  APP_ENV: "staging",
  DATABASE_URL: "postgres://user:pass@localhost:5432/db",
  CONFIG_BOT_TOKEN: "111:config-secret-token",
  CONFIG_BOT_WEBHOOK_SECRET: "cfg-secret-0123456789",
  BUSINESS_BOT_TOKEN: "222:business-secret-token",
  BUSINESS_BOT_WEBHOOK_SECRET: "biz-secret-0123456789",
  BUSINESS_BOT_ID: "999000",
  GEMINI_API_KEY: "gem-key"
});

describe("Read Receipts Phase 2 — Gateway & Webhook", () => {
  it("Gateway: sends readBusinessMessage using BUSINESS_BOT_TOKEN and exact parameters", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );
    const gateway = new TelegramFetchGateway(
      "111:config-secret-token",
      "222:business-secret-token",
      fetchMock as unknown as typeof fetch
    );

    const res = await gateway.readBusinessMessage({
      businessConnectionId: "bc-123",
      chatId: 555666,
      messageId: 777
    });

    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.telegram.org/bot222:business-secret-token/readBusinessMessage");
    expect(url).not.toContain("config-secret-token");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      business_connection_id: "bc-123",
      chat_id: 555666,
      message_id: 777
    });
  });

  it("Gateway: handles Telegram permission error, 24h restriction error, and network failure safely", async () => {
    const permissionFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 403,
          description: "Forbidden: not enough rights to read messages"
        }),
        { status: 403, headers: { "content-type": "application/json" } }
      )
    );
    const gw1 = new TelegramFetchGateway(
      "111:cfg",
      "222:biz",
      permissionFetch as unknown as typeof fetch
    );
    const permRes = await gw1.readBusinessMessage({
      businessConnectionId: "bc-1",
      chatId: 1,
      messageId: 2
    });
    expect(permRes.ok).toBe(false);

    const oldMsgFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: "Bad Request: BUSINESS_MESSAGE_TOO_OLD"
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      )
    );
    const gw2 = new TelegramFetchGateway(
      "111:cfg",
      "222:biz",
      oldMsgFetch as unknown as typeof fetch
    );
    const oldRes = await gw2.readBusinessMessage({
      businessConnectionId: "bc-1",
      chatId: 1,
      messageId: 2
    });
    expect(oldRes.ok).toBe(false);

    const netFetch = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const gw3 = new TelegramFetchGateway(
      "111:cfg",
      "222:biz",
      netFetch as unknown as typeof fetch
    );
    const netRes = await gw3.readBusinessMessage({
      businessConnectionId: "bc-1",
      chatId: 1,
      messageId: 2
    });
    expect(netRes).toEqual({
      ok: false,
      classification: {
        kind: "DELIVERY_UNKNOWN",
        reason: "socket hang up"
      }
    });
  });

  it("Webhook: schedules readBusinessMessage via waitUntil only after ingestion resolves and tolerates failures without logging secrets", async () => {
    const order: string[] = [];
    const waitUntilPromises: Array<Promise<unknown>> = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const ingestRepo = {
        ingestBusinessMessageAtomically: vi.fn(async (): Promise<IngestMessageResult> => {
          order.push("ingest_resolved");
          return {
            deduplicated: false,
            staged: false,
            suppressed: false,
            eligible: true,
            outboxEventId: "outbox-1",
            reconciledDraftId: null,
            readReceipt: {
              businessConnectionId: "bc-1",
              chatId: 4242,
              messageId: 99
            }
          };
        })
      } as unknown as IngestRepository;

      const outboxDispatcher = {
        dispatchWithQueueFallback: vi.fn(async () => "DELIVERED")
      } as unknown as OutboxDispatcher;

      const telegramGateway: Pick<TelegramGateway, "readBusinessMessage"> = {
        readBusinessMessage: vi.fn(async () => {
          order.push("read_called");
          throw new Error("simulated network failure");
        })
      };

      const req = new Request("https://example.com/webhooks/business-bot", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "biz-secret-0123456789"
        },
        body: JSON.stringify({
          update_id: 1001,
          business_message: {
            message_id: 99,
            date: 1700000000,
            business_connection_id: "bc-1",
            chat: { id: 4242, type: "private" },
            from: { id: 4242, is_bot: false, first_name: "Alex" },
            text: "Hey!"
          }
        })
      });

      const res = await handleBusinessBotWebhook(req, {
        env: TEST_ENV,
        ingestRepo,
        outboxDispatcher,
        telegramGateway,
        waitUntil: (p) => {
          waitUntilPromises.push(p);
        }
      });

      expect(res.status).toBe(200);
      await Promise.all(waitUntilPromises);

      expect(order).toEqual(["ingest_resolved", "read_called"]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0]?.[0] ?? "");
      expect(logged).toContain("business_read_receipt");
      expect(logged).not.toContain("business-secret-token");
      expect(logged).not.toContain("4242");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("Webhook: does not schedule readBusinessMessage when readReceipt is null or update is deduplicated", async () => {
    const readBusinessMessage = vi.fn(async () => ({ ok: true as const }));
    const outboxDispatcher = {
      dispatchWithQueueFallback: vi.fn(async () => "DELIVERED")
    } as unknown as OutboxDispatcher;

    for (const scenario of [
      { deduplicated: false, readReceipt: null },
      {
        deduplicated: true,
        readReceipt: { businessConnectionId: "bc-1", chatId: 4242, messageId: 99 }
      }
    ]) {
      const ingestRepo = {
        ingestBusinessMessageAtomically: vi.fn(async (): Promise<IngestMessageResult> => ({
          deduplicated: scenario.deduplicated,
          staged: false,
          suppressed: false,
          eligible: !scenario.deduplicated,
          outboxEventId: null,
          reconciledDraftId: null,
          readReceipt: scenario.readReceipt
        }))
      } as unknown as IngestRepository;

      const req = new Request("https://example.com/webhooks/business-bot", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "biz-secret-0123456789"
        },
        body: JSON.stringify({
          update_id: 1002,
          business_message: {
            message_id: 99,
            date: 1700000000,
            business_connection_id: "bc-1",
            chat: { id: 4242, type: "private" },
            from: { id: 4242, is_bot: false, first_name: "Alex" },
            text: "Hey!"
          }
        })
      });

      const res = await handleBusinessBotWebhook(req, {
        env: TEST_ENV,
        ingestRepo,
        outboxDispatcher,
        telegramGateway: { readBusinessMessage },
        waitUntil: () => {}
      });
      expect(res.status).toBe(200);
    }

    expect(readBusinessMessage).not.toHaveBeenCalled();
  });
});

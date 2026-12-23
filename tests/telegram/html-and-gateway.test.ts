import { describe, expect, it, vi } from "vitest";
import { TelegramFetchGateway } from "../../src/adapters/telegram-fetch-gateway.js";
import { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import type {
  ConfigNotificationRecord,
  NotificationRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";
import { escapeHtml } from "../../src/telegram/html.js";

describe("escapeHtml", () => {
  it("escapes &, <, >, double quotes, and single quotes", () => {
    expect(escapeHtml(`Alice & Bob <team> "pro" 'v1'`)).toBe(
      "Alice &amp; Bob &lt;team&gt; &quot;pro&quot; &#39;v1&#39;"
    );
  });

  it("neutralizes hostile HTML/script payloads and malformed tags", () => {
    const hostile = `<script>alert("xss")</script><b>fake</b> & <a href='http://x'>link`;
    const escaped = escapeHtml(hostile);
    expect(escaped).not.toContain("<");
    expect(escaped).not.toContain(">");
    expect(escaped).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;b&gt;fake&lt;/b&gt; &amp; &lt;a href=&#39;http://x&#39;&gt;link"
    );
  });
});

describe("TelegramFetchGateway parse_mode forwarding", () => {
  it("forwards parse_mode=HTML when parseMode='HTML' and omits parse_mode for plain text", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 42, date: 1700000000 } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const gateway = new TelegramFetchGateway("cfg-token", "biz-token", mockFetch);

    await gateway.sendConfigMessage({
      chatId: 123,
      text: "<b>Hello</b>",
      parseMode: "HTML"
    });
    await gateway.editConfigMessage({
      chatId: 123,
      messageId: 42,
      text: "<i>Updated</i>",
      parseMode: "HTML"
    });
    await gateway.sendConfigMessage({
      chatId: 123,
      text: "Plain text message"
    });

    expect(capturedBodies[0]).toMatchObject({
      chat_id: 123,
      text: "<b>Hello</b>",
      parse_mode: "HTML"
    });
    expect(capturedBodies[1]).toMatchObject({
      chat_id: 123,
      message_id: 42,
      text: "<i>Updated</i>",
      parse_mode: "HTML"
    });
    expect(capturedBodies[2]).toEqual({
      chat_id: 123,
      text: "Plain text message"
    });
    expect(capturedBodies[2]).not.toHaveProperty("parse_mode");
  });
});

describe("TelegramFetchGateway.getBusinessBotUsername", () => {
  it("retrieves username via getMe, caches valid result, and never exposes token", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, result: { id: 1002, is_bot: true, username: "QoqerRizzBizBot" } }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const gateway = new TelegramFetchGateway("cfg-token", "1002:secretBizToken", mockFetch);

    const first = await gateway.getBusinessBotUsername();
    const second = await gateway.getBusinessBotUsername();

    expect(first).toBe("QoqerRizzBizBot");
    expect(second).toBe("QoqerRizzBizBot");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String((mockFetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).toContain(
      "/bot1002:secretBizToken/getMe"
    );
  });

  it("handles API failures and missing username gracefully without caching null", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("error", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { id: 1002, is_bot: true } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { id: 1002, is_bot: true, username: "@RecoveredBot" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      ) as unknown as typeof fetch;

    const gateway = new TelegramFetchGateway("cfg-token", "1002:secretBizToken", mockFetch);

    expect(await gateway.getBusinessBotUsername()).toBeNull();
    expect(await gateway.getBusinessBotUsername()).toBeNull();
    expect(await gateway.getBusinessBotUsername()).toBe("RecoveredBot");
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe("NotificationDispatcher parseMode forwarding", () => {
  it("forwards parseMode='HTML' only when specified on payloadJson", async () => {
    const notifications: ConfigNotificationRecord[] = [
      {
        id: "notif-html",
        ownerId: "owner-1",
        chatId: 555,
        idempotencyKey: "k-html",
        kind: "SEND_MESSAGE",
        targetTelegramMessageId: null,
        payloadJson: { text: "<b>HTML</b>", parseMode: "HTML" },
        status: "PENDING",
        attempts: 0,
        leaseToken: null,
        leaseUntil: null
      },
      {
        id: "notif-plain",
        ownerId: "owner-1",
        chatId: 555,
        idempotencyKey: "k-plain",
        kind: "SEND_MESSAGE",
        targetTelegramMessageId: null,
        payloadJson: { text: "Plain" },
        status: "PENDING",
        attempts: 0,
        leaseToken: null,
        leaseUntil: null
      }
    ];

    const notificationRepo = {
      claimNotificationForSend: vi.fn(
        async (id: string) => notifications.find((n) => n.id === id) ?? null
      ),
      markNotificationSent: vi.fn(async () => undefined)
    } as unknown as NotificationRepository;

    const telegramGateway = {
      sendConfigMessage: vi.fn(async () => ({
        ok: true as const,
        telegramMessageId: 1,
        sentAtUnix: 100
      })),
      editConfigMessage: vi.fn()
    } as unknown as TelegramGateway;

    const dispatcher = new NotificationDispatcher(notificationRepo, telegramGateway);

    await dispatcher.dispatchNotification("notif-html");
    await dispatcher.dispatchNotification("notif-plain");

    expect(telegramGateway.sendConfigMessage).toHaveBeenNthCalledWith(1, {
      chatId: 555,
      text: "<b>HTML</b>",
      parseMode: "HTML"
    });
    expect(telegramGateway.sendConfigMessage).toHaveBeenNthCalledWith(2, {
      chatId: 555,
      text: "Plain"
    });
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { GeminiAiProvider } from "../../src/adapters/gemini-ai-provider.js";
import { TelegramFetchGateway } from "../../src/adapters/telegram-fetch-gateway.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Cloudflare Workers global fetch binding regression", () => {
  it("TelegramFetchGateway default fetch does not invoke fetch with adapter instance as `this`", async () => {
    function strictGlobalFetch(this: unknown): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ ok: true, result: { message_id: 42, date: 1_700_000_000 } }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
    }

    globalThis.fetch = strictGlobalFetch as unknown as typeof fetch;

    const gateway = new TelegramFetchGateway("tok-a", "tok-b");
    const res = await gateway.sendConfigMessage({
      chatId: 123,
      text: "hello"
    });

    expect(res).toEqual({
      ok: true,
      telegramMessageId: 42,
      sentAtUnix: 1_700_000_000
    });
  });

  it("GeminiAiProvider default fetch does not invoke fetch with adapter instance as `this`", async () => {
    function strictGlobalFetch(this: unknown): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: JSON.stringify({ ok: true }) }] } }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
    }

    globalThis.fetch = strictGlobalFetch as unknown as typeof fetch;

    const provider = new GeminiAiProvider({ apiKey: "test-key" });
    const res = await provider.generateStructured({
      systemInstruction: "test",
      prompt: "test",
      schema: z.object({ ok: z.boolean() })
    });

    expect(res).toEqual({ ok: true });
  });
});

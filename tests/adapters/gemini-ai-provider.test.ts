import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { GeminiAiProvider } from "../../src/adapters/gemini-ai-provider.js";
import {
  AiProviderError,
  conversationAnalysisSchema
} from "../../src/ports/ai-provider.js";

function geminiOkResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }]
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

describe("GeminiAiProvider", () => {
  it("parses valid structured output and passes API key in header", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toContain("models/gemini-3.5-flash-lite:generateContent");
      expect(url).not.toContain("test-key");
      expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe(
        "test-key"
      );

      return geminiOkResponse(
        JSON.stringify({
          intent: "pricing_question",
          contactMood: "curious",
          humourOrSarcasmDetected: false,
          uncertaintyScore: 0.15,
          shouldReply: true,
          recommendedStrategy: "answer_concisely",
          requiresOwnerApproval: false,
          reasoning: "Customer asked for standard pricing"
        })
      );
    });

    const provider = new GeminiAiProvider({
      apiKey: "test-key",
      fetchFn: fetchMock as unknown as typeof fetch
    });

    const result = await provider.generateStructured({
      systemInstruction: "You are an analyzer.",
      prompt: "Analyze this message",
      schema: conversationAnalysisSchema
    });

    expect(result.intent).toBe("pricing_question");
    expect(result.shouldReply).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws non-retryable INVALID_OUTPUT on malformed JSON or schema mismatch", async () => {
    const malformedFetch = vi.fn(async () => geminiOkResponse("{not-json"));
    const provider1 = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 1,
      fetchFn: malformedFetch as unknown as typeof fetch
    });

    await expect(
      provider1.generateStructured({
        systemInstruction: "sys",
        prompt: "p",
        schema: z.object({ ok: z.boolean() })
      })
    ).rejects.toMatchObject({
      name: "AiProviderError",
      kind: "INVALID_OUTPUT",
      retryable: false
    });
    expect(malformedFetch).toHaveBeenCalledTimes(1);

    const mismatchFetch = vi.fn(async () =>
      geminiOkResponse(JSON.stringify({ ok: "not-a-boolean" }))
    );
    const provider2 = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 1,
      fetchFn: mismatchFetch as unknown as typeof fetch
    });

    await expect(
      provider2.generateStructured({
        systemInstruction: "sys",
        prompt: "p",
        schema: z.object({ ok: z.boolean() })
      })
    ).rejects.toMatchObject({
      kind: "INVALID_OUTPUT",
      retryable: false
    });
    expect(mismatchFetch).toHaveBeenCalledTimes(1);
  });

  it("retries once on 429/500 and fails immediately on 400", async () => {
    let calls = 0;
    const retryFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limit", { status: 429 });
      }
      return geminiOkResponse("Hello back!");
    });

    const provider = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 1,
      fetchFn: retryFetch as unknown as typeof fetch
    });
    const text = await provider.generateText({
      systemInstruction: "sys",
      prompt: "hi"
    });
    expect(text).toBe("Hello back!");
    expect(retryFetch).toHaveBeenCalledTimes(2);

    const badReqFetch = vi.fn(async () => new Response("bad", { status: 400 }));
    const provider2 = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 1,
      fetchFn: badReqFetch as unknown as typeof fetch
    });

    await expect(
      provider2.generateText({ systemInstruction: "sys", prompt: "hi" })
    ).rejects.toMatchObject({
      kind: "PERMANENT",
      retryable: false,
      statusCode: 400
    });
    expect(badReqFetch).toHaveBeenCalledTimes(1);
  });

  it("propagates caller AbortSignal as retryable TIMEOUT error", async () => {
    const controller = new AbortController();
    controller.abort();

    const fetchMock = vi.fn();
    const provider = new GeminiAiProvider({
      apiKey: "k",
      fetchFn: fetchMock as unknown as typeof fetch
    });

    await expect(
      provider.generateText({
        systemInstruction: "sys",
        prompt: "hi",
        signal: controller.signal
      })
    ).rejects.toBeInstanceOf(AiProviderError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries 500 server error, rejects empty/blocked candidates, and handles in-flight timeoutMs", async () => {
    // 1. Retries 500 response
    let calls500 = 0;
    const fetch500 = vi.fn(async () => {
      calls500 += 1;
      if (calls500 === 1) {
        return new Response("internal error", { status: 500 });
      }
      return geminiOkResponse("Recovered after 500");
    });
    const provider500 = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 1,
      fetchFn: fetch500 as unknown as typeof fetch
    });
    expect(
      await provider500.generateText({ systemInstruction: "sys", prompt: "hi" })
    ).toBe("Recovered after 500");
    expect(fetch500).toHaveBeenCalledTimes(2);

    // 2. Empty/blocked candidates fail with INVALID_OUTPUT without retrying
    const fetchBlocked = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ candidates: [{ finishReason: "SAFETY" }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
    );
    const providerBlocked = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 1,
      fetchFn: fetchBlocked as unknown as typeof fetch
    });
    await expect(
      providerBlocked.generateText({ systemInstruction: "sys", prompt: "hi" })
    ).rejects.toMatchObject({
      kind: "INVALID_OUTPUT",
      retryable: false
    });
    expect(fetchBlocked).toHaveBeenCalledTimes(1);

    // 3. In-flight timeoutMs triggers TIMEOUT error
    const fetchSlow = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Timed out", "TimeoutError"));
          });
        })
    );
    const providerSlow = new GeminiAiProvider({
      apiKey: "k",
      maxRetries: 0,
      fetchFn: fetchSlow as unknown as typeof fetch
    });
    await expect(
      providerSlow.generateText({
        systemInstruction: "sys",
        prompt: "hi",
        timeoutMs: 25
      })
    ).rejects.toMatchObject({
      kind: "TIMEOUT",
      retryable: true
    });
  });

  it("uses explicit model override when provided", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("models/gemini-custom-test:generateContent");
      return geminiOkResponse("ok");
    });

    const provider = new GeminiAiProvider({
      apiKey: "test-key",
      model: "gemini-custom-test",
      fetchFn: fetchMock as unknown as typeof fetch
    });

    const out = await provider.generateText({
      systemInstruction: "sys",
      prompt: "hi"
    });
    expect(out).toBe("ok");
  });
});

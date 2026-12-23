import { describe, expect, it } from "vitest";
import { createAiProvider } from "../../src/adapters/ai-provider-factory.js";
import { GeminiAiProvider } from "../../src/adapters/gemini-ai-provider.js";
import { MockAiProvider } from "../../src/adapters/mock-ai-provider.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import {
  AiProviderError,
  conversationAnalysisSchema,
  draftEvaluationSchema
} from "../../src/ports/ai-provider.js";

describe("MockAiProvider & createAiProvider", () => {
  it("returns deterministic structured outputs for analysis and evaluation schemas", async () => {
    const mock = new MockAiProvider();
    expect(mock.providerName).toBe("mock");

    const analysis = await mock.generateStructured({
      systemInstruction: "sys",
      prompt: "msg",
      schema: conversationAnalysisSchema
    });
    expect(analysis.shouldReply).toBe(true);

    const evaluation = await mock.generateStructured({
      systemInstruction: "sys",
      prompt: "draft",
      schema: draftEvaluationSchema
    });
    expect(evaluation.passed).toBe(true);

    const text = await mock.generateText({ systemInstruction: "sys", prompt: "hi" });
    expect(text.length).toBeGreaterThan(0);
  });

  it("respects AbortSignal in MockAiProvider", async () => {
    const mock = new MockAiProvider();
    const controller = new AbortController();
    controller.abort();

    await expect(
      mock.generateText({
        systemInstruction: "sys",
        prompt: "hi",
        signal: controller.signal
      })
    ).rejects.toBeInstanceOf(AiProviderError);
  });

  it("selects MockAiProvider or GeminiAiProvider from WorkerEnv", () => {
    const baseEnv = {
      APP_ENV: "development",
      SYNTHETIC_DATA_ONLY: "true",
      DATABASE_URL: "postgres://localhost/db",
      CONFIG_BOT_TOKEN: "cfg-token",
      CONFIG_BOT_WEBHOOK_SECRET: "1234567890123456",
      BUSINESS_BOT_TOKEN: "biz-token",
      BUSINESS_BOT_WEBHOOK_SECRET: "1234567890123456",
      BUSINESS_BOT_ID: "12345"
    };

    const mockEnv = parseWorkerEnv({ ...baseEnv, AI_PROVIDER: "mock" });
    expect(createAiProvider(mockEnv)).toBeInstanceOf(MockAiProvider);

    const geminiEnv = parseWorkerEnv({
      ...baseEnv,
      AI_PROVIDER: "gemini",
      GEMINI_API_KEY: "gem-key"
    });
    expect(createAiProvider(geminiEnv)).toBeInstanceOf(GeminiAiProvider);
  });

  it("rejects mock provider in production and gemini without GEMINI_API_KEY in createAiProvider", () => {
    const baseParsed = parseWorkerEnv({
      APP_ENV: "development",
      SYNTHETIC_DATA_ONLY: "true",
      DATABASE_URL: "postgres://localhost/db",
      CONFIG_BOT_TOKEN: "cfg-token",
      CONFIG_BOT_WEBHOOK_SECRET: "1234567890123456",
      BUSINESS_BOT_TOKEN: "biz-token",
      BUSINESS_BOT_WEBHOOK_SECRET: "1234567890123456",
      BUSINESS_BOT_ID: "12345",
      AI_PROVIDER: "mock"
    });

    expect(() =>
      createAiProvider({
        ...baseParsed,
        APP_ENV: "production",
        SYNTHETIC_DATA_ONLY: false,
        AI_PROVIDER: "mock"
      })
    ).toThrow(/MockAiProvider cannot be used when APP_ENV=production/);

    expect(() =>
      createAiProvider({
        ...baseParsed,
        AI_PROVIDER: "gemini",
        GEMINI_API_KEY: undefined
      })
    ).toThrow(/GEMINI_API_KEY is required/);
  });
});

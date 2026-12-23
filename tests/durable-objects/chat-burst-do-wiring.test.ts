import { describe, expect, it, vi } from "vitest";
import { GeminiAiProvider } from "../../src/adapters/gemini-ai-provider.js";
import {
  AiReplyBurstReadyHandler,
  AuditOnlyBurstReadyHandler
} from "../../src/application/burst-ready-handler.js";
import { ChatBurstDO } from "../../src/durable-objects/chat-burst-do.js";

function makeFakeDurableObjectState(): DurableObjectState {
  const storage = {
    sql: {
      exec: vi.fn(() => ({
        toArray: () => [],
        rowsWritten: 0
      }))
    },
    transactionSync: vi.fn((fn: () => unknown) => fn()),
    getAlarm: vi.fn(async () => null),
    setAlarm: vi.fn(async () => {}),
    deleteAlarm: vi.fn(async () => {})
  };
  return { storage } as unknown as DurableObjectState;
}

const baseEnvBindings = {
  APP_ENV: "development",
  SYNTHETIC_DATA_ONLY: "true",
  DATABASE_URL: "postgres://user:pass@localhost:5432/qoqer_test",
  CONFIG_BOT_TOKEN: "123:config-token",
  CONFIG_BOT_WEBHOOK_SECRET: "config-secret-1234567890",
  BUSINESS_BOT_TOKEN: "456:business-token",
  BUSINESS_BOT_WEBHOOK_SECRET: "business-secret-1234567890",
  BUSINESS_BOT_ID: "999999",
  AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "test-gemini-secret-key",
  GEMINI_MODEL: "gemini-3.5-flash-lite"
};

describe("ChatBurstDO runtime wiring (Milestone 3A)", () => {
  it("constructs AiReplyBurstReadyHandler backed by GeminiAiProvider when AI_PROVIDER=gemini", () => {
    const state = makeFakeDurableObjectState();
    const doInstance = new ChatBurstDO(state, baseEnvBindings);

    const handler = doInstance.getBurstReadyHandler();
    expect(handler).toBeInstanceOf(AiReplyBurstReadyHandler);
    expect(handler).not.toBeInstanceOf(AuditOnlyBurstReadyHandler);

    const internalProvider = (handler as unknown as { aiProvider: unknown }).aiProvider;
    expect(internalProvider).toBeInstanceOf(GeminiAiProvider);
  });

  it("rejects AI_PROVIDER=mock in production during ChatBurstDO construction", () => {
    const state = makeFakeDurableObjectState();
    expect(
      () =>
        new ChatBurstDO(state, {
          ...baseEnvBindings,
          APP_ENV: "production",
          SYNTHETIC_DATA_ONLY: "false",
          AI_PROVIDER: "mock"
        })
    ).toThrow(/AI_PROVIDER=mock/);
  });

  it("rejects AI_PROVIDER=gemini without GEMINI_API_KEY during ChatBurstDO construction", () => {
    const state = makeFakeDurableObjectState();
    const { GEMINI_API_KEY: _omitted, ...envWithoutKey } = baseEnvBindings;
    expect(() => new ChatBurstDO(state, envWithoutKey)).toThrow(/GEMINI_API_KEY/);
  });
});

import { describe, expect, it } from "vitest";
import { parseWorkerEnv } from "../../src/config/env.js";

const validDevEnv = {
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
};

describe("parseWorkerEnv", () => {
  it("parses valid synthetic development environment", () => {
    const parsed = parseWorkerEnv(validDevEnv);
    expect(parsed.BUSINESS_BOT_ID).toBe(1002);
    expect(parsed.SYNTHETIC_DATA_ONLY).toBe(true);
  });

  it("rejects production environment if SYNTHETIC_DATA_ONLY is true", () => {
    expect(() =>
      parseWorkerEnv({
        ...validDevEnv,
        APP_ENV: "production",
        SYNTHETIC_DATA_ONLY: "true"
      })
    ).toThrow(/SYNTHETIC_DATA_ONLY/);
  });

  it("requires GEMINI_API_KEY when AI_PROVIDER is gemini", () => {
    const { GEMINI_API_KEY: _removed, ...withoutKey } = validDevEnv;
    expect(() => parseWorkerEnv(withoutKey)).toThrow(/GEMINI_API_KEY/);
  });
});

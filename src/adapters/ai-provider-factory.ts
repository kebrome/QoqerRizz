import type { WorkerEnv } from "../config/env.js";
import type { AiProvider } from "../ports/ai-provider.js";
import { GeminiAiProvider } from "./gemini-ai-provider.js";
import { MockAiProvider } from "./mock-ai-provider.js";

export function createAiProvider(env: WorkerEnv): AiProvider {
  if (env.APP_ENV === "production" && env.AI_PROVIDER === "mock") {
    throw new Error("MockAiProvider cannot be used when APP_ENV=production");
  }

  if (env.AI_PROVIDER === "mock") {
    return new MockAiProvider();
  }

  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is required when AI_PROVIDER=gemini");
  }

  return new GeminiAiProvider({
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL
  });
}

import { describe, expect, it } from "vitest";
import { classifyTelegramError } from "../../src/telegram/error-classifier.js";

describe("classifyTelegramError", () => {
  it("classifies HTTP 429 with retry_after as RETRYABLE_429", () => {
    const res = classifyTelegramError(429, {
      error_code: 429,
      description: "Too Many Requests: retry after 18",
      parameters: { retry_after: 18 }
    });
    expect(res).toEqual({
      kind: "RETRYABLE_429",
      retryAfterSec: 18,
      description: "Too Many Requests: retry after 18"
    });
  });

  it("classifies EDIT_MESSAGE 'message is not modified' as NOT_MODIFIED", () => {
    const res = classifyTelegramError(
      400,
      {
        error_code: 400,
        description: "Bad Request: message is not modified"
      },
      true
    );
    expect(res.kind).toBe("NOT_MODIFIED");
  });

  it("classifies documented 24h-window / BUSINESS_PEER_INVALID rejections as PERMANENT_24H_WINDOW", () => {
    const res = classifyTelegramError(400, {
      error_code: 400,
      description: "Bad Request: BUSINESS_PEER_INVALID"
    });
    expect(res.kind).toBe("PERMANENT_24H_WINDOW");
  });

  it("classifies other 400/403 rejections (e.g. blocked) as PERMANENT_OTHER", () => {
    const res = classifyTelegramError(403, {
      error_code: 403,
      description: "Forbidden: bot was blocked by the user"
    });
    expect(res).toEqual({
      kind: "PERMANENT_OTHER",
      errorCode: 403,
      description: "Forbidden: bot was blocked by the user"
    });
  });

  it("classifies HTTP 5xx and transport failures as DELIVERY_UNKNOWN", () => {
    expect(classifyTelegramError(502).kind).toBe("DELIVERY_UNKNOWN");
    expect(classifyTelegramError(504).kind).toBe("DELIVERY_UNKNOWN");
    expect(classifyTelegramError(0).kind).toBe("DELIVERY_UNKNOWN");
  });
});

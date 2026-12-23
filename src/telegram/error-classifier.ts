export interface TelegramApiErrorPayload {
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

export type TelegramErrorClassification =
  | { kind: "RETRYABLE_429"; retryAfterSec: number; description: string }
  | { kind: "NOT_MODIFIED"; description: string }
  | { kind: "PERMANENT_24H_WINDOW"; errorCode: number; description: string }
  | { kind: "PERMANENT_OTHER"; errorCode: number; description: string }
  | { kind: "DELIVERY_UNKNOWN"; reason: string };

const WINDOW_EXPIRED_PATTERNS: readonly RegExp[] = [
  /BUSINESS_PEER_INVALID/i,
  /24\s*hours?/i,
  /business.*(window|expired|inactive)/i,
  /reply window/i
];

/**
 * Classifies Telegram Bot API error responses conservatively:
 * - HTTP 429 with `retry_after` -> `RETRYABLE_429`
 * - HTTP 400 "message is not modified" on EDIT_MESSAGE -> `NOT_MODIFIED`
 * - HTTP 400/403 matching 24h-window descriptions -> `PERMANENT_24H_WINDOW`
 * - Other HTTP 400/403 -> `PERMANENT_OTHER`
 * - HTTP 5xx, missing error_code, or transport/timeout errors -> `DELIVERY_UNKNOWN`
 *
 * Note: Exact Telegram Business 24-hour rejection wording must be confirmed
 * against live Bot API responses in staging.
 */
export function classifyTelegramError(
  httpStatus: number,
  payload?: TelegramApiErrorPayload,
  isEditOperation = false
): TelegramErrorClassification {
  if (httpStatus >= 500 || httpStatus === 0) {
    return {
      kind: "DELIVERY_UNKNOWN",
      reason: `ambiguous_http_${httpStatus}`
    };
  }

  const code = payload?.error_code ?? httpStatus;
  const description = payload?.description ?? `HTTP ${httpStatus}`;

  if (code === 429) {
    const retryAfterSec = payload?.parameters?.retry_after;
    if (typeof retryAfterSec === "number" && retryAfterSec > 0) {
      return { kind: "RETRYABLE_429", retryAfterSec, description };
    }
    return { kind: "RETRYABLE_429", retryAfterSec: 5, description };
  }

  if (
    isEditOperation &&
    code === 400 &&
    /message is not modified/i.test(description)
  ) {
    return { kind: "NOT_MODIFIED", description };
  }

  if (code === 400 || code === 403) {
    if (WINDOW_EXPIRED_PATTERNS.some((re) => re.test(description))) {
      return { kind: "PERMANENT_24H_WINDOW", errorCode: code, description };
    }
    return { kind: "PERMANENT_OTHER", errorCode: code, description };
  }

  return {
    kind: "DELIVERY_UNKNOWN",
    reason: `unclassified_http_${httpStatus}:${description}`
  };
}

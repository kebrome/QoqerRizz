import {
  classifyTelegramError,
  type TelegramApiErrorPayload
} from "../telegram/error-classifier.js";
import type {
  AnswerCallbackQueryInput,
  BotCommand,
  EditConfigMessageInput,
  ReadBusinessMessageInput,
  SendBusinessMessageInput,
  SendConfigMessageInput,
  TelegramAckResult,
  TelegramGateway,
  TelegramSendResult,
  TelegramWebhookInfo
} from "../ports/telegram-gateway.js";

interface TelegramApiSuccess {
  ok: true;
  result:
    | boolean
    | {
        message_id?: number;
        date?: number;
      };
}

export class TelegramFetchGateway implements TelegramGateway {
  private cachedBusinessBotUsername: { value: string; expiresAtMs: number } | null = null;
  private static readonly USERNAME_CACHE_TTL_MS = 10 * 60 * 1000;

  constructor(
    private readonly configBotToken: string,
    private readonly businessBotToken: string,
    private readonly fetchFn: typeof fetch = (...args) => globalThis.fetch(...args)
  ) {}

  async sendBusinessMessage(
    input: SendBusinessMessageInput
  ): Promise<TelegramSendResult> {
    return this.callMessageMethod(this.businessBotToken, "sendMessage", {
      business_connection_id: input.businessConnectionId,
      chat_id: input.chatId,
      text: input.text,
      ...(input.replyToMessageId !== undefined
        ? { reply_to_message_id: input.replyToMessageId }
        : {})
    });
  }

  async sendConfigMessage(
    input: SendConfigMessageInput
  ): Promise<TelegramSendResult> {
    return this.callMessageMethod(this.configBotToken, "sendMessage", {
      chat_id: input.chatId,
      text: input.text,
      ...(input.parseMode ? { parse_mode: input.parseMode } : {}),
      ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {})
    });
  }

  async editConfigMessage(
    input: EditConfigMessageInput
  ): Promise<TelegramSendResult> {
    return this.callMessageMethod(
      this.configBotToken,
      "editMessageText",
      {
        chat_id: input.chatId,
        message_id: input.messageId,
        text: input.text,
        ...(input.parseMode ? { parse_mode: input.parseMode } : {}),
        ...(input.replyMarkup ? { reply_markup: input.replyMarkup } : {})
      },
      true
    );
  }

  async answerCallbackQuery(
    input: AnswerCallbackQueryInput
  ): Promise<TelegramAckResult> {
    return this.callConfigAckMethod("answerCallbackQuery", {
      callback_query_id: input.callbackQueryId,
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.showAlert !== undefined ? { show_alert: input.showAlert } : {})
    });
  }

  async setConfigBotCommands(commands: BotCommand[]): Promise<TelegramAckResult> {
    return this.callConfigAckMethod("setMyCommands", { commands });
  }

  async getBusinessBotUsername(): Promise<string | null> {
    const now = Date.now();
    if (
      this.cachedBusinessBotUsername &&
      this.cachedBusinessBotUsername.expiresAtMs > now
    ) {
      return this.cachedBusinessBotUsername.value;
    }

    const url = `https://api.telegram.org/bot${this.businessBotToken}/getMe`;
    try {
      const res = await this.fetchFn(url, { method: "GET" });
      if (!res.ok) {
        return null;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        result?: { username?: unknown };
      };
      const raw =
        data.ok && typeof data.result?.username === "string"
          ? data.result.username.trim().replace(/^@+/, "")
          : "";
      if (!raw) {
        return null;
      }
      this.cachedBusinessBotUsername = {
        value: raw,
        expiresAtMs: now + TelegramFetchGateway.USERNAME_CACHE_TTL_MS
      };
      return raw;
    } catch {
      return null;
    }
  }

  async getBusinessWebhookInfo(): Promise<TelegramWebhookInfo | null> {
    const url = `https://api.telegram.org/bot${this.businessBotToken}/getWebhookInfo`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await this.fetchFn(url, {
        method: "GET",
        signal: controller.signal
      });
      if (!res.ok) {
        return null;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        result?: {
          url?: unknown;
          pending_update_count?: unknown;
          last_error_date?: unknown;
          last_error_message?: unknown;
        };
      };
      if (!data.ok || !data.result || typeof data.result !== "object") {
        return null;
      }

      const rawUrl = typeof data.result.url === "string" ? data.result.url.trim() : "";
      let webhookOriginPath: string | null = null;
      if (rawUrl) {
        try {
          const parsed = new URL(rawUrl);
          webhookOriginPath = `${parsed.origin}${parsed.pathname}`;
        } catch {
          webhookOriginPath = null;
        }
      }

      const pendingUpdateCount =
        typeof data.result.pending_update_count === "number" &&
        Number.isFinite(data.result.pending_update_count)
          ? Math.max(0, Math.floor(data.result.pending_update_count))
          : 0;

      const lastErrorDate =
        typeof data.result.last_error_date === "number" &&
        Number.isFinite(data.result.last_error_date)
          ? data.result.last_error_date
          : null;

      const rawErrorMessage =
        typeof data.result.last_error_message === "string"
          ? data.result.last_error_message
          : null;

      return {
        hasWebhookUrl: rawUrl.length > 0,
        webhookOriginPath,
        pendingUpdateCount,
        lastErrorDate,
        lastErrorMessage: rawErrorMessage
          ? sanitizeTelegramErrorMessage(rawErrorMessage)
          : null
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async readBusinessMessage(
    input: ReadBusinessMessageInput
  ): Promise<TelegramAckResult> {
    return this.callAckMethod(this.businessBotToken, "readBusinessMessage", {
      business_connection_id: input.businessConnectionId,
      chat_id: input.chatId,
      message_id: input.messageId
    });
  }

  private async callConfigAckMethod(
    method: string,
    body: Record<string, unknown>
  ): Promise<TelegramAckResult> {
    return this.callAckMethod(this.configBotToken, method, body);
  }

  private async callAckMethod(
    token: string,
    method: string,
    body: Record<string, unknown>
  ): Promise<TelegramAckResult> {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });

      if (res.ok) {
        return { ok: true };
      }

      const payload = (await res.json().catch(() => ({}))) as TelegramApiErrorPayload;
      return {
        ok: false,
        classification: classifyTelegramError(res.status, payload, false)
      };
    } catch (error) {
      return {
        ok: false,
        classification: {
          kind: "DELIVERY_UNKNOWN",
          reason: error instanceof Error ? error.message : "network_error"
        }
      };
    }
  }

  private async callMessageMethod(
    token: string,
    method: "sendMessage" | "editMessageText",
    body: Record<string, unknown>,
    isEdit = false
  ): Promise<TelegramSendResult> {
    const url = `https://api.telegram.org/bot${token}/${method}`;
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });

      if (res.ok) {
        const data = (await res.json()) as TelegramApiSuccess;
        if (typeof data.result === "object" && data.result.message_id) {
          return {
            ok: true,
            telegramMessageId: data.result.message_id,
            sentAtUnix: data.result.date ?? Math.floor(Date.now() / 1000)
          };
        }
        return {
          ok: false,
          classification: {
            kind: "DELIVERY_UNKNOWN",
            reason: "missing_message_id_in_200_response"
          }
        };
      }

      const payload = (await res.json().catch(() => ({}))) as TelegramApiErrorPayload;
      return {
        ok: false,
        classification: classifyTelegramError(res.status, payload, isEdit)
      };
    } catch (error) {
      return {
        ok: false,
        classification: {
          kind: "DELIVERY_UNKNOWN",
          reason: error instanceof Error ? error.message : "network_error"
        }
      };
    }
  }
}

function sanitizeTelegramErrorMessage(raw: string): string | null {
  const cleaned = raw
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]")
    .replace(/https?:\/\/\S+/g, (match) => {
      try {
        const parsed = new URL(match);
        return `${parsed.origin}${parsed.pathname}`;
      } catch {
        return "[URL]";
      }
    })
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return null;
  }
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

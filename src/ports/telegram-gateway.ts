import type { TelegramErrorClassification } from "../telegram/error-classifier.js";

export interface InlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface ReplyKeyboardButton {
  text: string;
}

export interface ReplyKeyboardMarkup {
  keyboard: ReplyKeyboardButton[][];
  resize_keyboard?: boolean;
  is_persistent?: boolean;
  one_time_keyboard?: boolean;
}

export type ConfigReplyMarkup = InlineKeyboardMarkup | ReplyKeyboardMarkup;

export interface BotCommand {
  command: string;
  description: string;
}

export interface SendBusinessMessageInput {
  businessConnectionId: string;
  chatId: number;
  text: string;
  replyToMessageId?: number;
}

export type TelegramParseMode = "HTML";

export interface SendConfigMessageInput {
  chatId: number;
  text: string;
  parseMode?: TelegramParseMode;
  replyMarkup?: ConfigReplyMarkup;
}

export interface EditConfigMessageInput {
  chatId: number;
  messageId: number;
  text: string;
  parseMode?: TelegramParseMode;
  replyMarkup?: InlineKeyboardMarkup;
}

export interface AnswerCallbackQueryInput {
  callbackQueryId: string;
  text?: string;
  showAlert?: boolean;
}

export type TelegramSendResult =
  | { ok: true; telegramMessageId: number; sentAtUnix: number }
  | { ok: false; classification: TelegramErrorClassification };

export type TelegramAckResult =
  | { ok: true }
  | { ok: false; classification: TelegramErrorClassification };

export interface ReadBusinessMessageInput {
  businessConnectionId: string;
  chatId: number;
  messageId: number;
}

export interface TelegramWebhookInfo {
  hasWebhookUrl: boolean;
  webhookOriginPath: string | null;
  pendingUpdateCount: number;
  lastErrorDate: number | null;
  lastErrorMessage: string | null;
}

export interface TelegramGateway {
  sendBusinessMessage(input: SendBusinessMessageInput): Promise<TelegramSendResult>;
  sendConfigMessage(input: SendConfigMessageInput): Promise<TelegramSendResult>;
  editConfigMessage(input: EditConfigMessageInput): Promise<TelegramSendResult>;
  answerCallbackQuery(input: AnswerCallbackQueryInput): Promise<TelegramAckResult>;
  setConfigBotCommands?(commands: BotCommand[]): Promise<TelegramAckResult>;
  getBusinessBotUsername?(): Promise<string | null>;
  getBusinessWebhookInfo?(): Promise<TelegramWebhookInfo | null>;
  readBusinessMessage?(input: ReadBusinessMessageInput): Promise<TelegramAckResult>;
}

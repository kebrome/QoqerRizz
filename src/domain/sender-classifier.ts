import type { SenderRole } from "./types.js";

export interface TelegramSenderInput {
  from?: {
    id: number;
    is_bot?: boolean | undefined;
  };
  sender_business_bot?: {
    id: number;
    is_bot?: boolean | undefined;
  };
  chatId: number;
  ownerTelegramUserId: number;
  qoqerRizzBusinessBotId: number;
}

export interface SenderClassification {
  role: SenderRole;
  reason: string;
}

/**
 * Classifies an incoming `business_message` sender conservatively:
 * 1. If `sender_business_bot.id` matches QoqerRizz's Business Bot ID -> `BOT_AUTO`.
 * 2. If `sender_business_bot` is present with a different bot ID -> `AMBIGUOUS` (another bot).
 * 3. If `from` is missing or `from.is_bot` is true -> `AMBIGUOUS`.
 * 4. If `from.id === ownerTelegramUserId` and `sender_business_bot` is absent -> `OWNER_MANUAL`.
 * 5. If `from.id !== ownerTelegramUserId` and `from.id === chatId` -> `CONTACT`.
 * 6. Otherwise -> `AMBIGUOUS` (never auto-classified as `OWNER_MANUAL`).
 */
export function classifyBusinessMessageSender(
  input: TelegramSenderInput
): SenderClassification {
  if (input.sender_business_bot) {
    if (input.sender_business_bot.id === input.qoqerRizzBusinessBotId) {
      return {
        role: "BOT_AUTO",
        reason: "sender_business_bot.id matches QoqerRizz Business Bot ID"
      };
    }
    return {
      role: "AMBIGUOUS",
      reason: "sender_business_bot.id belongs to another bot"
    };
  }

  if (!input.from) {
    return {
      role: "AMBIGUOUS",
      reason: "Missing from field on business_message"
    };
  }

  if (input.from.is_bot) {
    return {
      role: "AMBIGUOUS",
      reason: "from.is_bot is true without matching sender_business_bot"
    };
  }

  if (input.from.id === input.ownerTelegramUserId) {
    return {
      role: "OWNER_MANUAL",
      reason: "from.id matches owner and sender_business_bot is absent"
    };
  }

  if (input.from.id === input.chatId) {
    return {
      role: "CONTACT",
      reason: "from.id matches private chat contact ID"
    };
  }

  return {
    role: "AMBIGUOUS",
    reason: "from.id matches neither owner nor chatId"
  };
}

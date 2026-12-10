import { describe, expect, it } from "vitest";
import { classifyBusinessMessageSender } from "../../src/domain/sender-classifier.js";

const OWNER_ID = 111111;
const CONTACT_ID = 222222;
const QOQER_BIZ_BOT_ID = 999999;
const OTHER_BOT_ID = 888888;

describe("classifyBusinessMessageSender", () => {
  it("classifies message with matching sender_business_bot.id as BOT_AUTO", () => {
    const result = classifyBusinessMessageSender({
      from: { id: OWNER_ID, is_bot: false },
      sender_business_bot: { id: QOQER_BIZ_BOT_ID, is_bot: true },
      chatId: CONTACT_ID,
      ownerTelegramUserId: OWNER_ID,
      qoqerRizzBusinessBotId: QOQER_BIZ_BOT_ID
    });

    expect(result.role).toBe("BOT_AUTO");
  });

  it("classifies message with different sender_business_bot.id as AMBIGUOUS", () => {
    const result = classifyBusinessMessageSender({
      from: { id: OWNER_ID, is_bot: false },
      sender_business_bot: { id: OTHER_BOT_ID, is_bot: true },
      chatId: CONTACT_ID,
      ownerTelegramUserId: OWNER_ID,
      qoqerRizzBusinessBotId: QOQER_BIZ_BOT_ID
    });

    expect(result.role).toBe("AMBIGUOUS");
  });

  it("classifies message from owner without sender_business_bot as OWNER_MANUAL", () => {
    const result = classifyBusinessMessageSender({
      from: { id: OWNER_ID, is_bot: false },
      chatId: CONTACT_ID,
      ownerTelegramUserId: OWNER_ID,
      qoqerRizzBusinessBotId: QOQER_BIZ_BOT_ID
    });

    expect(result.role).toBe("OWNER_MANUAL");
  });

  it("classifies message from contact matching chatId as CONTACT", () => {
    const result = classifyBusinessMessageSender({
      from: { id: CONTACT_ID, is_bot: false },
      chatId: CONTACT_ID,
      ownerTelegramUserId: OWNER_ID,
      qoqerRizzBusinessBotId: QOQER_BIZ_BOT_ID
    });

    expect(result.role).toBe("CONTACT");
  });

  it("treats missing from field conservatively as AMBIGUOUS", () => {
    const result = classifyBusinessMessageSender({
      chatId: CONTACT_ID,
      ownerTelegramUserId: OWNER_ID,
      qoqerRizzBusinessBotId: QOQER_BIZ_BOT_ID
    });

    expect(result.role).toBe("AMBIGUOUS");
  });

  it("never classifies a bot sender without matching sender_business_bot as OWNER_MANUAL", () => {
    const result = classifyBusinessMessageSender({
      from: { id: OWNER_ID, is_bot: true },
      chatId: CONTACT_ID,
      ownerTelegramUserId: OWNER_ID,
      qoqerRizzBusinessBotId: QOQER_BIZ_BOT_ID
    });

    expect(result.role).toBe("AMBIGUOUS");
  });
});

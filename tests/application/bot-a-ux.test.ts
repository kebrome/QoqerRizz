import { describe, expect, it, vi } from "vitest";
import {
  buildMainReplyKeyboard,
  CONFIG_BOT_COMMANDS,
  ConfigBotService,
  MAIN_MENU_BUTTONS
} from "../../src/application/config-bot-service.js";
import type { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import type { PendingReplayService } from "../../src/application/pending-replay-service.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository,
  ContactControlRepository,
  ConversationBriefRepository,
  NotificationRepository,
  OwnerRecord,
  OwnerRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

const testEnv = parseWorkerEnv({
  APP_ENV: "staging",
  SYNTHETIC_DATA_ONLY: "true",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/qoqer_rizz_staging",
  CONFIG_BOT_TOKEN: "1001:tokenA",
  CONFIG_BOT_WEBHOOK_SECRET: "secret-a-at-least-16-chars",
  BUSINESS_BOT_TOKEN: "1002:tokenB",
  BUSINESS_BOT_WEBHOOK_SECRET: "secret-b-at-least-16-chars",
  BUSINESS_BOT_ID: "1002",
  AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "test-synthetic-key"
});

const activeOwner: OwnerRecord = {
  id: "owner-1",
  telegramUserId: 555,
  username: "alice",
  displayName: "Alice",
  configChatId: 555,
  status: "ACTIVE",
  onboardingStep: "COMPLETED",
  interactionStateJson: null,
  replyMode: "APPROVAL",
  defaultNewContactTone: "casual and warm",
  burstWindowSec: 6,
  maxWaitSec: 45,
  autoPauseOnOwnerReplyMin: 30,
  urgentKeywords: [],
  consentVersion: "v1-synthetic-dev",
  consentedAt: new Date(1000)
};

const activeConnection: BusinessConnectionRecord = {
  id: "conn-1",
  ownerId: "owner-1",
  telegramUserId: 555,
  telegramConnectionId: "tg-conn-1",
  userChatId: 555,
  status: "ACTIVE",
  isEnabled: true,
  assistantEnabled: true,
  label: null,
  rightsJson: {
    canReply: true,
    canReadMessages: true,
    canDeleteSentMessages: false,
    canDeleteAllMessages: false
  },
  lastConnectionUpdateId: 1
};

function makeUxSetup(params?: {
  owner?: Partial<OwnerRecord>;
  connections?: BusinessConnectionRecord[];
}) {
  const owner: OwnerRecord = { ...activeOwner, ...params?.owner };
  const connections = params?.connections ?? [activeConnection];
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const waitUntilPromises: Promise<unknown>[] = [];

  const ownerRepo: OwnerRepository = {
    findById: vi.fn(async () => owner),
    findByTelegramUserId: vi.fn(async (tgId) =>
      tgId === owner.telegramUserId ? owner : null
    ),
    isDeletedAccount: vi.fn(async () => false),
    upsertOnStartAtomically: vi.fn(async (input) => {
      capturedPayloads.push(input.buildNotification(owner).payloadJson);
      return {
        deduplicated: false,
        deletedTombstone: false,
        owner,
        notificationId: "notif-start"
      };
    }),
    reregisterDeletedOwnerAtomically: vi.fn(),
    completeConsentAndAdvanceAtomically: vi.fn(),
    completeOnboardingAndLinkAtomically: vi.fn(),
    updateSettingsAtomically: vi.fn(async (input) => {
      Object.assign(owner, input.patch);
      if (input.notification) {
        capturedPayloads.push(input.notification.payloadJson);
      }
      return {
        deduplicated: false,
        notificationId: "notif-settings"
      };
    }),
    deleteOwnerDataAtomically: vi.fn()
  };

  const connectionRepo = {
    listByOwnerId: vi.fn(async () => connections)
  } as unknown as BusinessConnectionRepository;

  const contactControlRepo = {
    listContactsForOwner: vi.fn(async () => [])
  } as unknown as ContactControlRepository;

  const briefRepo = {
    findActiveOrArmedByOwner: vi.fn(async () => null),
    createArmedBriefAtomically: vi.fn(async () => ({
      deduplicated: false,
      replacedPrevious: false,
      brief: {
        id: "brief-1",
        ownerId: owner.id,
        goal: "flirt",
        desiredStyle: "playful and confident",
        backgroundContext: "Met at campus coffee shop",
        boundaries: "Don't sound needy",
        status: "ARMED",
        businessConnectionId: null,
        contactId: null,
        claimedByMessageId: null,
        claimedAt: null,
        confirmationExpiresAt: null,
        activatedAt: null,
        expiresAt: new Date(Date.now() + 86_400_000),
        createdAt: new Date(),
        updatedAt: new Date()
      }
    }))
  } as unknown as ConversationBriefRepository;

  const telegramGateway: TelegramGateway = {
    sendConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 1,
      sentAtUnix: 100
    })),
    editConfigMessage: vi.fn(),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const })),
    setConfigBotCommands: vi.fn(async () => ({ ok: true as const })),
    sendBusinessMessage: vi.fn()
  };

  const notificationRepo = {
    createNotification: vi.fn(async (input: { payloadJson: Record<string, unknown> }) => {
      capturedPayloads.push(input.payloadJson);
      return { deduplicated: false, id: "notif-direct" };
    })
  } as unknown as NotificationRepository;

  const notificationDispatcher = {
    dispatchNotification: vi.fn(async () => undefined)
  } as unknown as NotificationDispatcher;

  const pendingReplayService = {} as unknown as PendingReplayService;

  const service = new ConfigBotService({
    env: testEnv,
    ownerRepo,
    connectionRepo,
    contactControlRepo,
    briefRepo,
    notificationRepo,
    notificationDispatcher,
    pendingReplayService,
    telegramGateway,
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    }
  });

  const flushWaitUntil = async () => {
    await Promise.all(waitUntilPromises);
  };

  const sendMessage = async (text: string, updateId = 100) => {
    await service.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_000 + updateId,
        text
      }
    });
    await flushWaitUntil();
  };

  const sendCallback = async (data: string, updateId = 200) => {
    await service.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: `cq-${updateId}`,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "chat-inst-1",
        message: {
          message_id: 50,
          date: 1_700_000_000,
          chat: { id: 555, type: "private" }
        },
        data
      }
    });
    await flushWaitUntil();
  };

  return {
    service,
    ownerRepo,
    telegramGateway,
    capturedPayloads,
    sendMessage,
    sendCallback
  };
}

describe("Bot A UX redesign", () => {
  it("registers Telegram command menu on /start and greets new users without jargon", async () => {
    const onboardingOwner: Partial<OwnerRecord> = {
      status: "ONBOARDING",
      onboardingStep: "CONSENT_PENDING",
      consentVersion: null,
      consentedAt: null
    };
    const ctx = makeUxSetup({ owner: onboardingOwner, connections: [] });

    await ctx.sendMessage("/start", 1);

    expect(ctx.telegramGateway.setConfigBotCommands).toHaveBeenCalledWith(CONFIG_BOT_COMMANDS);
    expect(CONFIG_BOT_COMMANDS.map((c) => c.command)).toEqual([
      "start",
      "prepare",
      "contacts",
      "settings",
      "help"
    ]);
    const payload = ctx.capturedPayloads[0] as { text: string; parseMode?: string };
    expect(payload.parseMode).toBe("HTML");
    expect(payload.text).toContain("Welcome to QoqerRizz");
    expect(payload.text).toContain("Privacy &amp; Permissions");
  });

  it("shows Home screen with persistent keyboard and status for returning active users", async () => {
    const ctx = makeUxSetup();

    await ctx.sendMessage("/start", 2);

    const payload = ctx.capturedPayloads[0] as {
      text: string;
      parseMode?: string;
      replyMarkup: unknown;
    };
    expect(payload.parseMode).toBe("HTML");
    expect(payload.text).toContain("Welcome back, Alice");
    expect(payload.text).toContain("<b>Assistant:</b> Ready");
    expect(payload.text).toContain("<b>Mode:</b> Review First");
    expect(payload.replyMarkup).toEqual(buildMainReplyKeyboard());
  });

  it("routes all persistent keyboard buttons and /prepare alias", async () => {
    const ctx = makeUxSetup();

    await ctx.sendMessage(MAIN_MENU_BUTTONS.START_CONVERSATION, 10);
    await ctx.sendMessage("/prepare", 11);
    await ctx.sendMessage(MAIN_MENU_BUTTONS.MY_CONVERSATIONS, 12);
    await ctx.sendMessage(MAIN_MENU_BUTTONS.SETTINGS, 13);
    await ctx.sendMessage(MAIN_MENU_BUTTONS.HELP, 14);

    const texts = ctx.capturedPayloads.map((p) => String(p.text));
    expect(texts[0]).toContain("New Conversation");
    expect(texts[0]).toContain("Step 1 of 4");
    expect(texts[1]).toContain("New Conversation");
    expect(texts[1]).toContain("Step 1 of 4");
    expect(texts[2]).toContain("No contacts yet.");
    expect(texts[3]).toContain("Settings");
    expect(texts[4]).toContain("How QoqerRizz Works");
  });

  it("supports inline Home, Settings, and Help navigation callbacks", async () => {
    const ctx = makeUxSetup();

    await ctx.sendCallback("nav:home", 20);
    await ctx.sendCallback("settings:home", 21);
    await ctx.sendCallback("help:show", 22);

    const texts = ctx.capturedPayloads.map((p) => String(p.text));
    expect(texts[0]).toContain("QoqerRizz Home");
    expect(texts[1]).toContain("Settings");
    expect(texts[2]).toContain("How QoqerRizz Works");
  });

  it("displays Step 1 of 4 through Step 4 of 4 progress during brief preparation", async () => {
    const ctx = makeUxSetup();

    await ctx.sendCallback("brief:start", 30);
    await ctx.sendCallback("brief:goal:flirt", 31);
    await ctx.sendMessage("Playful and confident", 32);
    await ctx.sendMessage("Met at campus coffee shop", 33);

    const texts = ctx.capturedPayloads.map((p) => String(p.text));
    expect(texts[0]).toContain("Step 1 of 4");
    expect(texts[1]).toContain("Step 2 of 4");
    expect(texts[2]).toContain("Step 3 of 4");
    expect(texts[3]).toContain("Step 4 of 4");
  });

  it("replies with friendly fallback on unrecognized text and recovers expired interaction state", async () => {
    const ctx = makeUxSetup();
    await ctx.sendMessage("hello random text", 40);

    const fallbackPayload = ctx.capturedPayloads[0] as {
      text: string;
      parseMode?: string;
      replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(fallbackPayload.parseMode).toBe("HTML");
    expect(fallbackPayload.text).toContain("Use the menu below or pick a quick action:");
    expect(fallbackPayload.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data)).toContain(
      "brief:start"
    );

    const expiredCtx = makeUxSetup({
      owner: {
        interactionStateJson: {
          awaiting: "BRIEF_CONTEXT",
          expiresAtIso: new Date(Date.now() - 60_000).toISOString(),
          briefDraft: {
            goal: "Flirt",
            desiredStyle: "playful"
          }
        }
      }
    });
    await expiredCtx.sendMessage("Some late text", 41);

    const expiredPayload = expiredCtx.capturedPayloads[0] as {
      text: string;
      replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(expiredPayload.text).toContain("That step timed out");
    expect(
      expiredPayload.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data)
    ).toContain("brief:start");
  });

  it("escapes dynamic owner names, styles, and urgency keywords in HTML screens", async () => {
    const ctx = makeUxSetup({
      owner: {
        defaultNewContactTone: `warm & <bold> "direct"`,
        urgentKeywords: [`<script>sos</script>`, `call & "now"`]
      }
    });

    await ctx.sendCallback("nav:home", 50);
    await ctx.sendCallback("settings:home", 51);

    const homeText = String(ctx.capturedPayloads[0]?.text);
    const settingsText = String(ctx.capturedPayloads[1]?.text);

    expect(homeText).toContain("warm &amp; &lt;bold&gt; &quot;direct&quot;");
    expect(settingsText).toContain("warm &amp; &lt;bold&gt; &quot;direct&quot;");
    expect(settingsText).toContain("&lt;script&gt;sos&lt;/script&gt;, call &amp; &quot;now&quot;");
    expect(settingsText).not.toContain("<script>");
  });
});

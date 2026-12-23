import { describe, expect, it, vi } from "vitest";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import type { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import type { PendingReplayService } from "../../src/application/pending-replay-service.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository,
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

const baseOwner: OwnerRecord = {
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
  burstWindowSec: 12,
  maxWaitSec: 45,
  autoPauseOnOwnerReplyMin: 30,
  urgentKeywords: [],
  consentVersion: "v1-synthetic-dev",
  consentedAt: new Date(1000)
};

function makeSetup(params?: {
  owner?: Partial<OwnerRecord>;
  connections?: BusinessConnectionRecord[];
  deduplicated?: boolean;
  businessBotUsername?: string | null;
}) {
  const owner = { ...baseOwner, ...params?.owner };
  const connections = params?.connections ?? [];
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
    completeConsentAndAdvanceAtomically: vi.fn(),
    completeOnboardingAndLinkAtomically: vi.fn(async (input) => {
      capturedPayloads.push(input.notification.payloadJson);
      return {
        deduplicated: false,
        linkedConnectionIds: [],
        notificationId: "notif-onboard"
      };
    }),
    updateSettingsAtomically: vi.fn(async (input) => {
      Object.assign(owner, input.patch);
      if (input.notification) {
        capturedPayloads.push(input.notification.payloadJson);
      }
      return {
        deduplicated: params?.deduplicated ?? false,
        notificationId: "notif-verify"
      };
    }),
    deleteOwnerDataAtomically: vi.fn(),
    reregisterDeletedOwnerAtomically: vi.fn()
  };

  const connectionRepo = {
    listByOwnerId: vi.fn(async () => connections)
  } as unknown as BusinessConnectionRepository;

  const telegramGateway: TelegramGateway = {
    sendConfigMessage: vi.fn(async () => ({ ok: true as const, telegramMessageId: 1, sentAtUnix: 100 })),
    editConfigMessage: vi.fn(),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const })),
    getBusinessBotUsername: vi.fn(async () =>
      params?.businessBotUsername !== undefined ? params.businessBotUsername : "QoqerRizzBizBot"
    ),
    sendBusinessMessage: vi.fn()
  };

  const notificationDispatcher = {
    dispatchNotification: vi.fn(async () => {})
  } as unknown as NotificationDispatcher;

  const pendingReplayService = {
    replayForConnection: vi.fn(async () => {})
  } as unknown as PendingReplayService;

  const service = new ConfigBotService({
    env: testEnv,
    ownerRepo,
    connectionRepo,
    notificationRepo: {} as NotificationRepository,
    notificationDispatcher,
    pendingReplayService,
    telegramGateway,
    waitUntil: (p) => {
      waitUntilPromises.push(p);
    }
  });

  return {
    service,
    ownerRepo,
    connectionRepo,
    telegramGateway,
    notificationDispatcher,
    capturedPayloads,
    flushWaitUntil: () => Promise.all(waitUntilPromises)
  };
}

function makeVerifyCallback(updateId: number, fromId = 555, chatId = 555) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      chat_instance: "inst-1",
      from: { id: fromId, is_bot: false, first_name: "Alice" },
      message: {
        message_id: 10,
        date: 1_700_000_000,
        chat: { id: chatId, type: "private" as const }
      },
      data: "conn:verify"
    }
  };
}

const activeConnection: BusinessConnectionRecord = {
  id: "conn-1",
  ownerId: "owner-1",
  telegramUserId: 555,
  telegramConnectionId: "tg-conn-1",
  userChatId: 555,
  status: "ACTIVE",
  isEnabled: true,
  assistantEnabled: true,
  label: "Alice's Telegram",
  rightsJson: {
    canReply: true,
    canReadMessages: true,
    canDeleteSentMessages: false,
    canDeleteAllMessages: false
  },
  lastConnectionUpdateId: 100
};

describe("Onboarding connection guide & conn:verify (ConfigBotService)", () => {
  it("sends step-by-step Telegram Business guide and 'I've connected it' button on onboarding completion", async () => {
    const ctx = makeSetup({
      owner: { status: "ONBOARDING", onboardingStep: "TONE_SETUP" }
    });

    await ctx.service.handleUpdate({
      update_id: 2001,
      callback_query: {
        id: "cq-2001",
        chat_instance: "inst-1",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        message: {
          message_id: 9,
          date: 1_700_000_000,
          chat: { id: 555, type: "private" }
        },
        data: "tone:preset:casual"
      }
    });
    await ctx.flushWaitUntil();

    const payload = ctx.capturedPayloads[0] as {
      text: string;
      replyMarkup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    expect(payload.text).toContain("Style Saved");
    expect(payload.text).toContain("Step 1 of 8");
    expect(payload.text).toContain("<b>Reply Mode:</b> Review First");
    expect(payload.replyMarkup.inline_keyboard[0]?.[0]).toEqual({
      text: "Next →",
      callback_data: "conn:step:2"
    });
    expect(payload.replyMarkup.inline_keyboard[1]?.[0]).toEqual({
      text: "✓ I Already Connected It",
      callback_data: "conn:verify"
    });
  });

  it("conn:verify confirms active connected state with can_reply without switching mode or sending business messages", async () => {
    const ctx = makeSetup({ connections: [activeConnection] });

    await ctx.service.handleUpdate(makeVerifyCallback(2002));
    await ctx.flushWaitUntil();

    expect(ctx.telegramGateway.answerCallbackQuery).toHaveBeenCalledWith({
      callbackQueryId: "cq-2002"
    });
    expect(ctx.connectionRepo.listByOwnerId).toHaveBeenCalledWith("owner-1");
    expect(ctx.ownerRepo.updateSettingsAtomically).toHaveBeenCalledWith(
      expect.objectContaining({ patch: { interactionStateJson: null } })
    );
    expect(ctx.telegramGateway.sendBusinessMessage).not.toHaveBeenCalled();

    const payload = ctx.capturedPayloads[0] as {
      text: string;
      replyMarkup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    };
    expect(payload.text).toContain("You're all set!");
    expect(payload.text).toContain("<b>Telegram:</b> Connected");
    expect(payload.text).toContain("<b>Reply Mode:</b> Review First");
    expect(payload.replyMarkup?.inline_keyboard.flat().map((b) => b.callback_data)).toContain(
      "nav:home"
    );
  });

  it("conn:verify explains missing connection and provides retry button when disconnected (0 connections)", async () => {
    const ctx = makeSetup({ connections: [] });

    await ctx.service.handleUpdate(makeVerifyCallback(2003));
    await ctx.flushWaitUntil();

    const payload = ctx.capturedPayloads[0] as {
      text: string;
      replyMarkup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(payload.text).toContain("No Telegram connection found yet");
    expect(payload.text).toContain("Settings → Account → Chat Automation");
    expect(payload.replyMarkup?.inline_keyboard[0]?.[0]?.callback_data).toBe("conn:verify");
  });

  it("conn:verify explains inactive/disabled connection and provides retry button", async () => {
    const ctx = makeSetup({
      connections: [
        {
          ...activeConnection,
          status: "DISABLED",
          isEnabled: false
        }
      ]
    });

    await ctx.service.handleUpdate(makeVerifyCallback(2004));
    await ctx.flushWaitUntil();

    const payload = ctx.capturedPayloads[0] as {
      text: string;
      replyMarkup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(payload.text).toContain("Connection is inactive in Telegram");
    expect(payload.replyMarkup?.inline_keyboard[0]?.[0]?.callback_data).toBe("conn:verify");
  });

  it("conn:verify explains missing can_reply permission and how to fix it", async () => {
    const ctx = makeSetup({
      connections: [
        {
          ...activeConnection,
          status: "INSUFFICIENT_PERMISSIONS",
          rightsJson: {
            ...activeConnection.rightsJson,
            canReply: false
          }
        }
      ]
    });

    await ctx.service.handleUpdate(makeVerifyCallback(2005));
    await ctx.flushWaitUntil();

    const payload = ctx.capturedPayloads[0] as {
      text: string;
      replyMarkup?: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(payload.text).toContain("Permission needed: Reply to messages");
    expect(payload.text).toContain("Reply to messages");
    expect(payload.replyMarkup?.inline_keyboard[0]?.[0]?.callback_data).toBe("conn:verify");
  });

  it("enforces owner identity and idempotent callback deduplication on conn:verify", async () => {
    const wrongUserCtx = makeSetup({ connections: [activeConnection] });
    await wrongUserCtx.service.handleUpdate(makeVerifyCallback(2006, 999, 999));
    expect(wrongUserCtx.connectionRepo.listByOwnerId).not.toHaveBeenCalled();
    expect(wrongUserCtx.notificationDispatcher.dispatchNotification).not.toHaveBeenCalled();

    const dupCtx = makeSetup({
      connections: [activeConnection],
      deduplicated: true
    });
    await dupCtx.service.handleUpdate(makeVerifyCallback(2007));
    await dupCtx.flushWaitUntil();
    expect(dupCtx.notificationDispatcher.dispatchNotification).not.toHaveBeenCalled();
  });

  it("walks through Steps 1-7 with Next/Back/Home and copy-friendly @username from getMe", async () => {
    const ctx = makeSetup({ connections: [], businessBotUsername: "QoqerRizzBizBot" });

    for (let step = 1; step <= 7; step += 1) {
      await ctx.service.handleUpdate({
        update_id: 2100 + step,
        callback_query: {
          id: `cq-step-${step}`,
          from: { id: 555, is_bot: false, first_name: "Alice" },
          chat_instance: "ci-1",
          message: { message_id: 10, date: 1_700_000_000, chat: { id: 555, type: "private" } },
          data: `conn:step:${step}`
        }
      });
    }
    await ctx.flushWaitUntil();

    expect(ctx.capturedPayloads).toHaveLength(7);
    const stepTexts = ctx.capturedPayloads.map((p) => String(p.text));
    const stepButtons = ctx.capturedPayloads.map((p) =>
      ((p.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard)
        .flat()
        .map((b) => b.callback_data)
    );

    for (let i = 0; i < 7; i += 1) {
      expect(stepTexts[i]).toContain(`Step ${i + 1} of 8`);
      expect(stepButtons[i]).toContain("nav:home");
      if (i > 0) {
        expect(stepButtons[i]).toContain(`conn:step:${i}`);
      }
      if (i < 6) {
        expect(stepButtons[i]).toContain(`conn:step:${i + 2}`);
      } else {
        expect(stepButtons[i]).toContain("conn:verify");
      }
    }

    expect(stepTexts[1]).toContain("Open Telegram Settings");
    expect(stepTexts[2]).toContain("Account");
    expect(stepTexts[3]).toContain("Chat Automation");
    expect(stepTexts[4]).toContain("<code>@QoqerRizzBizBot</code>");
    expect(stepTexts[5]).toContain("private chats");
    expect(stepTexts[6]).toContain("Reply to messages");
  });

  it("handles missing Business Bot username gracefully on Step 5", async () => {
    const ctx = makeSetup({ connections: [], businessBotUsername: null });

    await ctx.service.handleUpdate({
      update_id: 2202,
      callback_query: {
        id: "cq-step-5-null",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "ci-1",
        message: { message_id: 10, date: 1_700_000_000, chat: { id: 555, type: "private" } },
        data: "conn:step:5"
      }
    });
    await ctx.flushWaitUntil();

    const payload = ctx.capturedPayloads[0] as { text: string };
    expect(payload.text).toContain("Step 5 of 8");
    expect(payload.text).toContain("QoqerRizz Business");
    expect(payload.text).not.toContain("@null");
    expect(payload.text).not.toContain("@undefined");
  });

  it("resumes interrupted onboarding at tone step and offers Connect Telegram on Home when disconnected", async () => {
    const ctx = makeSetup({ connections: [] });

    await ctx.service.handleUpdate({
      update_id: 2300,
      callback_query: {
        id: "cq-home",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "ci-1",
        message: { message_id: 10, date: 1_700_000_000, chat: { id: 555, type: "private" } },
        data: "nav:home"
      }
    });
    await ctx.flushWaitUntil();

    const homePayload = ctx.capturedPayloads[0] as {
      text: string;
      replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(homePayload.text).toContain("Not connected yet");
    expect(homePayload.text).toContain("Your profile is saved");
    expect(homePayload.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data)).toContain(
      "conn:step:1"
    );
  });

  it("persists walkthrough step across Next/Back, resumes via /start and Home across all steps, and survives 15m+ interaction expiry", async () => {
    for (let step = 1; step <= 7; step += 1) {
      const ctx = makeSetup({ connections: [], businessBotUsername: "QoqerRizzBizBot" });

      // Navigate to step N
      await ctx.service.handleUpdate({
        update_id: 2400 + step,
        callback_query: {
          id: `cq-persist-${step}`,
          from: { id: 555, is_bot: false, first_name: "Alice" },
          chat_instance: "ci-1",
          message: { message_id: 10, date: 1_700_000_000, chat: { id: 555, type: "private" } },
          data: `conn:step:${step}`
        }
      });

      // Simulate user leaving Telegram and returning > 15 minutes later with /start
      await ctx.service.handleUpdate({
        update_id: 2500 + step,
        message: {
          message_id: 20 + step,
          from: { id: 555, is_bot: false, first_name: "Alice" },
          chat: { id: 555, type: "private" },
          date: 1_700_002_000 + step,
          text: "/start"
        }
      });

      // Simulate returning via Home button
      await ctx.service.handleUpdate({
        update_id: 2600 + step,
        callback_query: {
          id: `cq-home-${step}`,
          from: { id: 555, is_bot: false, first_name: "Alice" },
          chat_instance: "ci-1",
          message: { message_id: 10, date: 1_700_002_100, chat: { id: 555, type: "private" } },
          data: "nav:home"
        }
      });
      await ctx.flushWaitUntil();

      // Payloads: [0]=step N, [1]=/start Welcome back, [2]=resumed step N, [3]=Home with Resume button
      expect(String(ctx.capturedPayloads[2]?.text)).toContain(`Step ${step} of 8`);
      const homePayload = ctx.capturedPayloads[3] as {
        text: string;
        replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
      };
      expect(homePayload.text).toContain(`Step ${step} of 8`);
      expect(homePayload.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data)).toContain(
        `conn:step:${step}`
      );
    }

    // Verify expired transient interaction (e.g. BRIEF_CONTEXT > 15m old) does NOT wipe walkthrough progress
    const expiredCtx = makeSetup({
      connections: [],
      owner: {
        interactionStateJson: {
          awaiting: "BRIEF_CONTEXT",
          expiresAtIso: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          connectionWalkthroughStep: 5,
          connectionWalkthroughVersion: 2
        }
      }
    });
    await expiredCtx.service.handleUpdate({
      update_id: 2700,
      message: {
        message_id: 99,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat: { id: 555, type: "private" },
        date: 1_700_003_000,
        text: "late input"
      }
    });
    await expiredCtx.service.handleUpdate({
      update_id: 2701,
      callback_query: {
        id: "cq-after-expiry",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "ci-1",
        message: { message_id: 10, date: 1_700_003_010, chat: { id: 555, type: "private" } },
        data: "nav:home"
      }
    });
    await expiredCtx.flushWaitUntil();

    const afterExpiryHome = expiredCtx.capturedPayloads[1] as { text: string };
    expect(afterExpiryHome.text).toContain("Step 5 of 8");
  });

  it("returns Back from failed Step 8 verification to Step 7, clears progress on verified completion, and resets on Restart Setup", async () => {
    const failedCtx = makeSetup({
      connections: [],
      owner: { interactionStateJson: { connectionWalkthroughStep: 7 } }
    });
    await failedCtx.service.handleUpdate(makeVerifyCallback(2800));
    await failedCtx.flushWaitUntil();

    const failedMarkup = (
      failedCtx.capturedPayloads[0] as {
        replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
      }
    ).replyMarkup;
    const failedCallbacks = failedMarkup.inline_keyboard.flat().map((b) => b.callback_data);
    expect(failedCallbacks).toContain("conn:step:7");
    expect(failedCallbacks).toContain("conn:step:1");

    // Restart Setup resets progress to Step 1
    await failedCtx.service.handleUpdate({
      update_id: 2801,
      callback_query: {
        id: "cq-restart",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "ci-1",
        message: { message_id: 10, date: 1_700_000_000, chat: { id: 555, type: "private" } },
        data: "conn:step:1"
      }
    });
    await failedCtx.flushWaitUntil();
    expect(failedCtx.ownerRepo.updateSettingsAtomically).toHaveBeenLastCalledWith(
      expect.objectContaining({
        patch: {
          interactionStateJson: {
            connectionWalkthroughStep: 1,
            connectionWalkthroughVersion: 2
          }
        }
      })
    );

    // Successful verification clears walkthrough progress
    const successCtx = makeSetup({
      connections: [activeConnection],
      owner: { interactionStateJson: { connectionWalkthroughStep: 7 } }
    });
    await successCtx.service.handleUpdate(makeVerifyCallback(2802));
    await successCtx.flushWaitUntil();
    expect(successCtx.ownerRepo.updateSettingsAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: { interactionStateJson: null }
      })
    );
  });

  it("safely restarts users with legacy unversioned walkthrough progress at Step 1 of the new Chat Automation walkthrough", async () => {
    const legacyCtx = makeSetup({
      connections: [],
      owner: {
        interactionStateJson: {
          connectionWalkthroughStep: 4
        }
      }
    });

    await legacyCtx.service.handleUpdate({
      update_id: 2900,
      callback_query: {
        id: "cq-legacy-home",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "ci-1",
        message: { message_id: 10, date: 1_700_000_000, chat: { id: 555, type: "private" } },
        data: "nav:home"
      }
    });
    await legacyCtx.flushWaitUntil();

    const homePayload = legacyCtx.capturedPayloads[0] as {
      text: string;
      replyMarkup: { inline_keyboard: Array<Array<{ callback_data: string }>> };
    };
    expect(homePayload.text).toContain("Step 1 of 8");
    expect(homePayload.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data)).toContain(
      "conn:step:1"
    );
    expect(homePayload.replyMarkup.inline_keyboard.flat().map((b) => b.callback_data)).not.toContain(
      "conn:step:4"
    );
  });
});

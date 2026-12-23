import { describe, expect, it, vi } from "vitest";
import {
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
  DraftGenerationRepository,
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
  burstWindowSec: 6,
  maxWaitSec: 45,
  autoPauseOnOwnerReplyMin: 30,
  urgentKeywords: [],
  consentVersion: "v1-synthetic-dev",
  consentedAt: new Date(1000)
};

const validConnection: BusinessConnectionRecord = {
  id: "conn-1",
  ownerId: "owner-1",
  telegramUserId: 555,
  telegramConnectionId: "tg-conn-1",
  userChatId: 555,
  status: "ACTIVE",
  isEnabled: true,
  assistantEnabled: true,
  label: "Alice",
  rightsJson: {
    canReply: true,
    canReadMessages: true,
    canDeleteSentMessages: false,
    canDeleteAllMessages: false
  },
  lastConnectionUpdateId: 1
};

function makeSetup(params?: {
  owner?: Partial<OwnerRecord>;
  connections?: BusinessConnectionRecord[];
}) {
  const owner: OwnerRecord = { ...baseOwner, ...params?.owner };
  let connections: BusinessConnectionRecord[] = params?.connections ?? [];
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const waitUntilPromises: Promise<unknown>[] = [];

  const ownerRepo: OwnerRepository = {
    findById: vi.fn(async () => owner),
    findByTelegramUserId: vi.fn(async (tgId) =>
      tgId === owner.telegramUserId ? owner : null
    ),
    isDeletedAccount: vi.fn(async () => false),
    upsertOnStartAtomically: vi.fn(),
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
        notificationId: `notif-${capturedPayloads.length}`
      };
    }),
    deleteOwnerDataAtomically: vi.fn()
  };

  const connectionRepo = {
    listByOwnerId: vi.fn(async () => connections)
  } as unknown as BusinessConnectionRepository;

  const existingContacts = [
    {
      id: "contact-1",
      displayName: "Sarah",
      username: "sarah_k",
      isPaused: false,
      pausedUntil: null
    }
  ];

  const contactControlRepo = {
    listContactsForOwner: vi.fn(async () => existingContacts),
    setContactManualTakeoverAtomically: vi.fn(),
    resumeContactAiAtomically: vi.fn()
  } as unknown as ContactControlRepository;

  const briefRepo = {
    armBriefAtomically: vi.fn(async (input) => ({
      id: "brief-1",
      ownerId: input.ownerId,
      goal: input.goal,
      desiredStyle: input.desiredStyle,
      backgroundContext: input.backgroundContext,
      boundaries: input.boundaries,
      status: "ARMED"
    })),
    confirmBriefCandidateAtomically: vi.fn(),
    declineBriefCandidateAtomically: vi.fn()
  } as unknown as ConversationBriefRepository;

  const draftGenerationRepo = {
    approveDraftAtomically: vi.fn(),
    rejectDraftAtomically: vi.fn(),
    editAndApproveDraftAtomically: vi.fn()
  } as unknown as DraftGenerationRepository;

  const telegramGateway: TelegramGateway = {
    sendConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 1,
      sentAtUnix: 100
    })),
    editConfigMessage: vi.fn(),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const })),
    getBusinessBotUsername: vi.fn(async () => "QoqerRizzBizBot"),
    sendBusinessMessage: vi.fn()
  };

  const notificationRepo = {} as unknown as NotificationRepository;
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
    draftGenerationRepo,
    notificationRepo,
    notificationDispatcher,
    pendingReplayService,
    telegramGateway,
    waitUntil: (p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    }
  });

  const sendMessage = async (text: string, updateId: number) => {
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
    await Promise.all(waitUntilPromises);
  };

  const sendCallback = async (data: string, updateId: number) => {
    await service.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: `cq-${updateId}`,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat_instance: "ci-1",
        message: {
          message_id: 50,
          date: 1_700_000_000,
          chat: { id: 555, type: "private" }
        },
        data
      }
    });
    await Promise.all(waitUntilPromises);
  };

  const setConnections = (next: BusinessConnectionRecord[]) => {
    connections = next;
  };

  return {
    service,
    owner,
    capturedPayloads,
    contactControlRepo,
    briefRepo,
    draftGenerationRepo,
    sendMessage,
    sendCallback,
    setConnections
  };
}

describe("Telegram Connection Access Boundary", () => {
  it("blocks Start a Conversation, My Conversations, direct commands, and stale callbacks when disconnected", async () => {
    const ctx = makeSetup({
      connections: [],
      owner: { interactionStateJson: { connectionWalkthroughStep: 3, connectionWalkthroughVersion: 2 } }
    });

    await ctx.sendMessage(MAIN_MENU_BUTTONS.START_CONVERSATION, 1);
    await ctx.sendMessage(MAIN_MENU_BUTTONS.MY_CONVERSATIONS, 2);
    await ctx.sendMessage("/prepare", 3);
    await ctx.sendMessage("/new_conversation", 4);
    await ctx.sendMessage("/contacts", 5);
    await ctx.sendCallback("brief:start", 6);
    await ctx.sendCallback("brief:goal:flirt", 7);
    await ctx.sendCallback("brief:skip:style", 8);
    await ctx.sendCallback("brief:confirm:b1", 9);
    await ctx.sendCallback("contacts:list", 10);
    await ctx.sendCallback("contact:takeover:contact-1", 11);
    await ctx.sendCallback("contact:resume:contact-1", 12);
    await ctx.sendCallback("draft:approve:draft-1", 13);
    await ctx.sendCallback("draft:edit:draft-1", 14);
    await ctx.sendCallback("draft:reject:draft-1", 15);

    expect(ctx.contactControlRepo.listContactsForOwner).not.toHaveBeenCalled();
    expect(ctx.contactControlRepo.setContactManualTakeoverAtomically).not.toHaveBeenCalled();
    expect(ctx.contactControlRepo.resumeContactAiAtomically).not.toHaveBeenCalled();
    expect(ctx.briefRepo.armBriefAtomically).not.toHaveBeenCalled();
    expect(ctx.briefRepo.confirmBriefCandidateAtomically).not.toHaveBeenCalled();
    expect(ctx.draftGenerationRepo.approveDraftAtomically).not.toHaveBeenCalled();
    expect(ctx.draftGenerationRepo.rejectDraftAtomically).not.toHaveBeenCalled();

    for (const payload of ctx.capturedPayloads) {
      expect(String(payload.text)).toContain(
        "Before you start using QoqerRizz, connect your Telegram account."
      );
      const callbacks = (
        payload.replyMarkup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
      ).inline_keyboard
        .flat()
        .map((b) => b.callback_data);
      expect(callbacks).toContain("conn:step:3");
      expect(callbacks).toContain("conn:step:1");
      expect(callbacks).toContain("nav:home");
    }
  });

  it("blocks in-flight interactive brief/draft text inputs if connection is lost mid-flow", async () => {
    const ctx = makeSetup({
      connections: [],
      owner: {
        interactionStateJson: {
          awaiting: "BRIEF_BOUNDARIES",
          expiresAtIso: new Date(Date.now() + 60_000).toISOString(),
          briefDraft: {
            goal: "Flirt",
            desiredStyle: "playful",
            backgroundContext: "Campus"
          }
        }
      }
    });

    await ctx.sendMessage("Don't be needy", 20);
    expect(ctx.briefRepo.armBriefAtomically).not.toHaveBeenCalled();
    expect(String(ctx.capturedPayloads[0]?.text)).toContain(
      "Before you start using QoqerRizz, connect your Telegram account."
    );
  });

  it("blocks core features when Reply to messages (can_reply) is missing or connection is revoked", async () => {
    const missingReplyCtx = makeSetup({
      connections: [
        {
          ...validConnection,
          status: "INSUFFICIENT_PERMISSIONS",
          rightsJson: { ...validConnection.rightsJson, canReply: false }
        }
      ]
    });
    await missingReplyCtx.sendMessage("/prepare", 30);
    expect(String(missingReplyCtx.capturedPayloads[0]?.text)).toContain("Reply Permission Needed");
    expect(missingReplyCtx.briefRepo.armBriefAtomically).not.toHaveBeenCalled();

    const revokedCtx = makeSetup({
      connections: [
        {
          ...validConnection,
          status: "DISCONNECTED",
          isEnabled: false
        }
      ]
    });
    await revokedCtx.sendMessage("/contacts", 31);
    expect(String(revokedCtx.capturedPayloads[0]?.text)).toContain("Telegram Reconnection Required");
    expect(revokedCtx.contactControlRepo.listContactsForOwner).not.toHaveBeenCalled();
  });

  it("grants access when a valid connection exists and restores access with preserved data upon reconnection", async () => {
    const ctx = makeSetup({
      connections: [{ ...validConnection, status: "DISCONNECTED", isEnabled: false }]
    });

    // Blocked while disconnected
    await ctx.sendMessage("/contacts", 40);
    expect(ctx.contactControlRepo.listContactsForOwner).not.toHaveBeenCalled();

    // Reconnect
    ctx.setConnections([validConnection]);
    await ctx.sendMessage("/contacts", 41);
    expect(ctx.contactControlRepo.listContactsForOwner).toHaveBeenCalledTimes(1);
    expect(String(ctx.capturedPayloads[1]?.text)).toContain("Sarah (@sarah_k)");

    await ctx.sendCallback("brief:start", 42);
    expect(String(ctx.capturedPayloads[2]?.text)).toContain("Step 1 of 4");
  });

  it("keeps Home, Help, Settings, and connection walkthrough accessible while disconnected", async () => {
    const ctx = makeSetup({ connections: [] });

    await ctx.sendCallback("nav:home", 50);
    await ctx.sendMessage(MAIN_MENU_BUTTONS.HELP, 51);
    await ctx.sendMessage(MAIN_MENU_BUTTONS.SETTINGS, 52);
    await ctx.sendCallback("conn:step:1", 53);

    const texts = ctx.capturedPayloads.map((p) => String(p.text));
    expect(texts[0]).toContain("QoqerRizz Home");
    expect(texts[1]).toContain("How QoqerRizz Works");
    expect(texts[2]).toContain("Settings");
    expect(texts[3]).toContain("Step 1 of 8");
  });

  it("blocks EDIT_DRAFT text input and brief:decline when connection is revoked mid-flow", async () => {
    const ctx = makeSetup({
      connections: [{ ...validConnection, status: "DISCONNECTED", isEnabled: false }],
      owner: {
        interactionStateJson: {
          awaiting: "EDIT_DRAFT",
          draftId: "draft-1",
          expiresAtIso: new Date(Date.now() + 60_000).toISOString()
        }
      }
    });

    await ctx.sendMessage("Replacement text", 60);
    await ctx.sendCallback("brief:decline:brief-1", 61);

    expect(ctx.draftGenerationRepo.editAndApproveDraftAtomically).not.toHaveBeenCalled();
    expect(ctx.briefRepo.declineBriefCandidateAtomically).not.toHaveBeenCalled();
    expect(String(ctx.capturedPayloads[0]?.text)).toContain("Telegram Reconnection Required");
    expect(String(ctx.capturedPayloads[1]?.text)).toContain("Telegram Reconnection Required");
  });

  it("handles global owner pause and per-connection assistant pause without asking to reconnect Telegram", async () => {
    const ownerPausedCtx = makeSetup({
      owner: { status: "PAUSED" },
      connections: [validConnection]
    });
    await ownerPausedCtx.sendMessage("/prepare", 70);
    const ownerPausedText = String(ownerPausedCtx.capturedPayloads[0]?.text);
    expect(ownerPausedText).toContain("QoqerRizz Is Paused");
    expect(ownerPausedText).toContain("/resume");
    expect(ownerPausedText).not.toContain("Reconnection Required");

    const connPausedCtx = makeSetup({
      connections: [{ ...validConnection, assistantEnabled: false }]
    });
    await connPausedCtx.sendMessage("/contacts", 71);
    const connPausedText = String(connPausedCtx.capturedPayloads[0]?.text);
    expect(connPausedText).toContain("Assistant Is Paused");
    expect(connPausedText).toContain("/connections");
    expect(connPausedText).not.toContain("Reconnection Required");
  });
});

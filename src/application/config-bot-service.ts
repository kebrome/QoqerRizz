import { DEFAULT_ONBOARDING } from "../config/defaults.js";
import type { WorkerEnv } from "../config/env.js";
import {
  buildOwnerProfilePersistencePayload,
  extractOwnerIdentityProfile,
  getOwnerProfileFieldMeta,
  hasAnyOwnerProfileData,
  OWNER_PROFILE_FIELDS,
  validateOwnerProfileFieldInput,
  type OwnerIdentityProfile,
  type OwnerProfileFieldKey
} from "../domain/owner-profile.js";
import { escapeHtml } from "../telegram/html.js";
import type {
  BusinessConnectionRecord,
  BusinessConnectionRepository,
  ContactControlRepository,
  ConversationBriefRepository,
  DraftGenerationRepository,
  NotificationRepository,
  OwnerRecord,
  OwnerRepository,
  PersonalityRepository
} from "../ports/repositories.js";
import type {
  BotCommand,
  InlineKeyboardMarkup,
  ReplyKeyboardMarkup,
  TelegramGateway
} from "../ports/telegram-gateway.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUpdate
} from "../telegram/schemas.js";
import type { NotificationDispatcher } from "./notification-dispatcher.js";
import type { PendingReplayService } from "./pending-replay-service.js";

export const MAIN_MENU_BUTTONS = {
  START_CONVERSATION: "Start a Conversation",
  MY_CONVERSATIONS: "My Conversations",
  SETTINGS: "Settings",
  HELP: "Help"
} as const;

export const CONFIG_BOT_COMMANDS: BotCommand[] = [
  { command: "start", description: "Home & account status" },
  { command: "prepare", description: "Start a new conversation" },
  { command: "contacts", description: "My conversations & AI control" },
  { command: "settings", description: "Reply mode, style & preferences" },
  { command: "help", description: "How QoqerRizz works" }
];

export function buildMainReplyKeyboard(): ReplyKeyboardMarkup {
  return {
    keyboard: [
      [
        { text: MAIN_MENU_BUTTONS.START_CONVERSATION },
        { text: MAIN_MENU_BUTTONS.MY_CONVERSATIONS }
      ],
      [
        { text: MAIN_MENU_BUTTONS.SETTINGS },
        { text: MAIN_MENU_BUTTONS.HELP }
      ]
    ],
    resize_keyboard: true,
    is_persistent: true
  };
}

const CONNECTION_WALKTHROUGH_VERSION = 2;

function isReadyBusinessConnection(c: BusinessConnectionRecord): boolean {
  return (
    c.status === "ACTIVE" &&
    c.isEnabled &&
    c.assistantEnabled &&
    c.rightsJson.canReply
  );
}

function getSavedWalkthroughStep(owner: OwnerRecord): number | null {
  const step = owner.interactionStateJson?.connectionWalkthroughStep;
  if (typeof step !== "number" || !Number.isInteger(step) || step < 1 || step > 7) {
    return null;
  }
  // Users who started an older walkthrough version restart safely at Step 1 of the new route.
  if (owner.interactionStateJson?.connectionWalkthroughVersion !== CONNECTION_WALKTHROUGH_VERSION) {
    return 1;
  }
  return step;
}

function clearTransientInteractionState(
  owner: OwnerRecord
): OwnerRecord["interactionStateJson"] {
  const step = getSavedWalkthroughStep(owner);
  return step !== null
    ? {
        connectionWalkthroughStep: step,
        connectionWalkthroughVersion: CONNECTION_WALKTHROUGH_VERSION
      }
    : null;
}

function withTransientInteractionState(
  owner: OwnerRecord,
  transient: Omit<
    NonNullable<OwnerRecord["interactionStateJson"]>,
    "connectionWalkthroughStep" | "connectionWalkthroughVersion"
  >
): OwnerRecord["interactionStateJson"] {
  const step = getSavedWalkthroughStep(owner);
  return {
    ...(step !== null
      ? {
          connectionWalkthroughStep: step,
          connectionWalkthroughVersion: CONNECTION_WALKTHROUGH_VERSION
        }
      : {}),
    ...transient
  };
}

function withWalkthroughStep(
  owner: OwnerRecord,
  step: number | null
): OwnerRecord["interactionStateJson"] {
  const existing = owner.interactionStateJson;
  if (step === null) {
    if (!existing?.awaiting) return null;
    const {
      connectionWalkthroughStep: _removedStep,
      connectionWalkthroughVersion: _removedVersion,
      ...rest
    } = existing;
    return rest;
  }
  return {
    ...(existing?.awaiting ? existing : {}),
    connectionWalkthroughStep: step,
    connectionWalkthroughVersion: CONNECTION_WALKTHROUGH_VERSION
  };
}

function buildHomeInlineKeyboard(
  connected: boolean,
  savedWalkthroughStep: number | null = null
): InlineKeyboardMarkup {
  const connectButton =
    savedWalkthroughStep !== null
      ? { text: `▶ Resume Setup (${savedWalkthroughStep}/8)`, callback_data: `conn:step:${savedWalkthroughStep}` }
      : { text: "Connect Telegram", callback_data: "conn:step:1" };
  return {
    inline_keyboard: [
      [
        { text: "Start a Conversation", callback_data: "brief:start" },
        { text: "My Conversations", callback_data: "contacts:list" }
      ],
      [
        { text: "Settings", callback_data: "settings:home" },
        ...(connected
          ? [{ text: "Help", callback_data: "help:show" }]
          : [connectButton])
      ],
      ...(connected || savedWalkthroughStep === null
        ? []
        : [[{ text: "Restart Setup", callback_data: "conn:step:1" }]])
    ]
  };
}

const TONE_PRESETS: Record<string, string> = {
  friendly: "friendly and professional",
  casual: "casual and warm",
  concise: "concise and direct"
};

const BRIEF_GOAL_PRESETS: Record<string, string> = {
  flirt: "Flirt",
  get_acquainted: "Get acquainted",
  exchange_numbers: "Exchange numbers",
  casual: "Casual conversation"
};

function buildBriefGoalKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "Flirt", callback_data: "brief:goal:flirt" },
        { text: "Get Acquainted", callback_data: "brief:goal:get_acquainted" }
      ],
      [
        { text: "Exchange Numbers", callback_data: "brief:goal:exchange_numbers" },
        { text: "Casual Conversation", callback_data: "brief:goal:casual" }
      ],
      [
        { text: "Custom Goal", callback_data: "brief:goal:custom" },
        { text: "Cancel", callback_data: "brief:cancel_draft" }
      ]
    ]
  };
}

function buildBriefStepKeyboard(skipCallback: string): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "Skip", callback_data: skipCallback },
        { text: "Cancel", callback_data: "brief:cancel_draft" }
      ]
    ]
  };
}

export interface ConfigBotDeps {
  env: WorkerEnv;
  ownerRepo: OwnerRepository;
  connectionRepo: BusinessConnectionRepository;
  notificationRepo: NotificationRepository;
  notificationDispatcher: NotificationDispatcher;
  pendingReplayService: PendingReplayService;
  telegramGateway: TelegramGateway;
  draftGenerationRepo?: DraftGenerationRepository;
  briefRepo?: ConversationBriefRepository;
  contactControlRepo?: ContactControlRepository;
  personalityRepo?: PersonalityRepository;
  outboxQueue?: { send: (msg: { outboxEventId: string }) => Promise<unknown> };
  outboxDispatcher?: {
    dispatchWithQueueFallback: (outboxEventId: string) => Promise<unknown>;
  };
  waitUntil: (promise: Promise<unknown>) => void;
}

function formatDisplayName(user: {
  first_name: string;
  last_name?: string | undefined;
}): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ");
}

function buildConsentDisclosure(syntheticOnly: boolean): string {
  const aiNote = syntheticOnly
    ? "<i>Free-tier test mode is active — please use test/synthetic conversations for now.</i>"
    : "Your messages are processed by AI solely to draft replies on your behalf.";

  return (
    "✦ <b>Welcome to QoqerRizz</b> — <i>your personal AI wingman</i>\n\n" +
    "<b>How it works</b>\n" +
    "1. Brief me on your vibe before a chat <i>(optional)</i>\n" +
    "2. You send the first message in Telegram as yourself\n" +
    "3. When they reply, I draft natural responses in your voice\n\n" +
    "<b>Privacy &amp; Permissions</b>\n" +
    "• Only sees private chats you share via Telegram Business\n" +
    "• Starts in <b>Review First</b> — nothing sends without your approval\n" +
    "• Pause AI per contact or delete all data anytime\n" +
    `• ${aiNote}\n\n` +
    "<i>Tap below to accept and get started.</i>"
  );
}

function buildToneKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "Friendly & Professional", callback_data: "tone:preset:friendly" },
        { text: "Casual & Warm", callback_data: "tone:preset:casual" }
      ],
      [
        { text: "Concise & Direct", callback_data: "tone:preset:concise" },
        { text: "Custom Tone", callback_data: "tone:custom" }
      ]
    ]
  };
}

function buildConnectionWalkthroughStep(
  step: number,
  businessBotUsername: string | null
): { text: string; parseMode: "HTML"; replyMarkup: InlineKeyboardMarkup } {
  const safeUsername = businessBotUsername ? escapeHtml(businessBotUsername) : null;
  const botHandleHtml = safeUsername
    ? `<code>@${safeUsername}</code>`
    : "<b>QoqerRizz Business</b>";

  switch (step) {
    case 1:
      return {
        parseMode: "HTML",
        text:
          `🔗 <b>Connect Telegram</b> · <i>Step 1 of 8</i>\n\n` +
          `To draft replies for your chats, QoqerRizz needs to be linked to your Telegram account.\n\n` +
          `<i>Why this matters: Telegram keeps your chats private until you explicitly connect an assistant.</i>\n\n` +
          `Tap <b>Next →</b> to begin.`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Next →", callback_data: "conn:step:2" }],
            [
              { text: "✓ I Already Connected It", callback_data: "conn:verify" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
    case 2:
      return {
        parseMode: "HTML",
        text:
          `🔗 <b>Open Telegram Settings</b> · <i>Step 2 of 8</i>\n\n` +
          `Open <b>Settings</b> in Telegram <i>(bottom-right on iPhone, or tap ☰ menu on Android/Desktop)</i>.\n\n` +
          `<i>Why this matters: Your chat automation controls live inside Telegram Settings.</i>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Next →", callback_data: "conn:step:3" }],
            [
              { text: "← Back", callback_data: "conn:step:1" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
    case 3:
      return {
        parseMode: "HTML",
        text:
          `🔗 <b>Open Account</b> · <i>Step 3 of 8</i>\n\n` +
          `Inside Settings, tap <b>Account</b>.\n` +
          `<i>(On some Desktop or app versions, Chat Automation may appear directly in Settings.)</i>\n\n` +
          `<i>Why this matters: Chat Automation is linked to your personal Telegram account.</i>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Next →", callback_data: "conn:step:4" }],
            [
              { text: "← Back", callback_data: "conn:step:2" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
    case 4:
      return {
        parseMode: "HTML",
        text:
          `🔗 <b>Open Chat Automation</b> · <i>Step 4 of 8</i>\n\n` +
          `Tap <b>Chat Automation</b>.\n\n` +
          `<i>Why this matters: This screen lets you connect QoqerRizz and choose which chats it can help with.</i>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Next →", callback_data: "conn:step:5" }],
            [
              { text: "← Back", callback_data: "conn:step:3" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
    case 5:
      return {
        parseMode: "HTML",
        text: safeUsername
          ? `🔗 <b>Add QoqerRizz Business</b> · <i>Step 5 of 8</i>\n\n` +
            `Tap the username below to copy it:\n\n` +
            `<code>@${safeUsername}</code>\n\n` +
            `In <b>Chat Automation</b>, tap to add a bot and paste or select ${botHandleHtml}.\n\n` +
            `<i>Why this matters: Adding the exact bot links your account to QoqerRizz.</i>`
          : `🔗 <b>Add QoqerRizz Business</b> · <i>Step 5 of 8</i>\n\n` +
            `We couldn't load the bot username automatically right now. Tap <b>← Back</b> and then <b>Next →</b> in a moment, or search for <b>QoqerRizz Business</b> in <b>Chat Automation</b>.`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Next →", callback_data: "conn:step:6" }],
            [
              { text: "← Back", callback_data: "conn:step:4" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
    case 6:
      return {
        parseMode: "HTML",
        text:
          `🔗 <b>Choose Private Chats</b> · <i>Step 6 of 8</i>\n\n` +
          `Select which <b>private chats</b> QoqerRizz is allowed to access <i>(specific people or all private chats)</i>.\n\n` +
          `<i>Why this matters: You stay in full control — QoqerRizz only sees the private chats you allow.</i>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "Next →", callback_data: "conn:step:7" }],
            [
              { text: "← Back", callback_data: "conn:step:5" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
    case 7:
    default:
      return {
        parseMode: "HTML",
        text:
          `🔗 <b>Allow Replies &amp; Save</b> · <i>Step 7 of 8</i>\n\n` +
          `1. Turn on <b>Reply to messages</b> <i>(required)</i>\n` +
          `2. Turn on <b>Read messages</b> <i>(optional — enables automatic read receipts)</i>\n` +
          `3. Tap <b>Save</b> (or Done) in Telegram\n` +
          `4. Return here and tap <b>✓ Verify Connection</b>\n\n` +
          `<i>Why this matters: Without "Reply to messages" enabled and saved, QoqerRizz cannot send your approved or Auto-Send replies. "Read messages" is optional — QoqerRizz can still reply if you leave it off.</i>`,
        replyMarkup: {
          inline_keyboard: [
            [{ text: "✓ Verify Connection", callback_data: "conn:verify" }],
            [
              { text: "← Back", callback_data: "conn:step:6" },
              { text: "Home", callback_data: "nav:home" }
            ]
          ]
        }
      };
  }
}

function buildOnboardingCompletePayload(
  tone: string,
  replyMode: "APPROVAL" | "AUTO"
): { text: string; parseMode: "HTML"; replyMarkup: InlineKeyboardMarkup } {
  const modeLabel =
    replyMode === "AUTO"
      ? "Auto-Send <i>(confident replies send automatically)</i>"
      : "Review First <i>(recommended — you approve every reply)</i>";
  const step1 = buildConnectionWalkthroughStep(1, null);
  return {
    parseMode: "HTML",
    text:
      `✓ <b>Style Saved</b>\n` +
      `🛡 <b>Reply Mode:</b> ${modeLabel}\n` +
      `🎨 <b>Default Style:</b> ${escapeHtml(tone)}\n\n` +
      step1.text,
    replyMarkup: step1.replyMarkup
  };
}

function buildSettingsKeyboard(owner: OwnerRecord): InlineKeyboardMarkup {
  const nextMode = owner.replyMode === "APPROVAL" ? "AUTO" : "APPROVAL";
  const modeLabel =
    owner.replyMode === "APPROVAL"
      ? "Enable Auto-Send (Opt-in)"
      : "Switch to Review First (Safe)";

  return {
    inline_keyboard: [
      [{ text: modeLabel, callback_data: `mode:set:${nextMode}` }],
      [
        { text: "My Profile", callback_data: "profile:view" },
        { text: "Default Style", callback_data: "tone:custom" }
      ],
      [
        { text: "Reply Timing", callback_data: "settings:timing" },
        { text: "Urgency Keywords", callback_data: "settings:keywords" }
      ],
      [
        { text: "Telegram Connection", callback_data: "conn:step:1" },
        { text: "My Conversations", callback_data: "contacts:list" }
      ],
      [{ text: "Privacy & Delete Data", callback_data: "privacy:delete" }],
      [{ text: "Home", callback_data: "nav:home" }]
    ]
  };
}

export class ConfigBotService {
  constructor(private readonly deps: ConfigBotDeps) {}

  async handleUpdate(update: TelegramUpdate): Promise<{ handled: boolean }> {
    if (update.message) {
      await this.handleMessage(update.update_id, update.message);
      return { handled: true };
    }

    if (update.callback_query) {
      await this.handleCallbackQuery(update.update_id, update.callback_query);
      return { handled: true };
    }

    return { handled: false };
  }

  private scheduleNotification(notificationId: string | null): void {
    if (!notificationId) {
      return;
    }
    this.deps.waitUntil(
      this.deps.notificationDispatcher.dispatchNotification(notificationId)
    );
  }

  private async handleMessage(
    updateId: number,
    message: TelegramMessage
  ): Promise<void> {
    if (message.chat.type !== "private" || !message.from || message.from.is_bot) {
      return;
    }

    const text = (message.text ?? "").trim();
    const command = text.split(/\s+/)[0]?.toLowerCase() ?? "";

    if (command === "/start") {
      await this.handleStart(updateId, message);
      return;
    }

    const owner = await this.deps.ownerRepo.findByTelegramUserId(message.from.id);
    if (!owner || owner.configChatId !== message.chat.id) {
      await this.deps.telegramGateway.sendConfigMessage({
        chatId: message.chat.id,
        text: "Please send /start to register your QoqerRizz account first."
      });
      return;
    }

    if (
      command === "/help" ||
      text === MAIN_MENU_BUTTONS.HELP
    ) {
      await this.handleHelp(updateId, owner, message.chat.id);
      return;
    }

    if (command === "/status") {
      await this.handleStatus(updateId, owner, message.chat.id);
      return;
    }

    if (command === "/connections") {
      await this.handleConnections(updateId, owner, message.chat.id);
      return;
    }

    if (
      command === "/contacts" ||
      text === MAIN_MENU_BUTTONS.MY_CONVERSATIONS
    ) {
      await this.handleContacts(updateId, owner, message.chat.id);
      return;
    }

    if (
      command === "/new_conversation" ||
      command === "/prepare" ||
      text === MAIN_MENU_BUTTONS.START_CONVERSATION
    ) {
      await this.startBriefFlow(updateId, owner, message.chat.id);
      return;
    }

    if (command === "/cancel_brief") {
      await this.cancelArmedBrief(updateId, owner, message.chat.id);
      return;
    }

    if (
      command === "/settings" ||
      text === MAIN_MENU_BUTTONS.SETTINGS
    ) {
      await this.handleSettings(updateId, owner, message.chat.id);
      return;
    }

    if (command === "/pause") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          status: owner.status === "ONBOARDING" ? "ONBOARDING" : "PAUSED"
        },
        auditAction: "OWNER_PAUSED",
        notification: {
          chatId: message.chat.id,
          idempotencyKey: `cfg:${updateId}:PAUSE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text:
              owner.status === "ONBOARDING"
                ? "Complete onboarding first using /start."
                : "QoqerRizz is now PAUSED. No automated replies will be generated or sent until you run /resume."
          }
        }
      });
      if (!res.deduplicated) {
        this.scheduleNotification(res.notificationId);
      }
      return;
    }

    if (command === "/resume") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          status: owner.status === "ONBOARDING" ? "ONBOARDING" : "ACTIVE"
        },
        auditAction: "OWNER_RESUMED",
        notification: {
          chatId: message.chat.id,
          idempotencyKey: `cfg:${updateId}:RESUME`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text:
              owner.status === "ONBOARDING"
                ? "Complete onboarding first using /start."
                : "QoqerRizz is now ACTIVE."
          }
        }
      });
      if (!res.deduplicated) {
        this.scheduleNotification(res.notificationId);
      }
      return;
    }

    if (command === "/delete_my_data") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId: message.chat.id,
          idempotencyKey: `cfg:${updateId}:DELETE_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text:
              "Are you sure you want to permanently delete all your QoqerRizz data (profile, contacts, messages, drafts, and connections)? This cannot be undone.",
            replyMarkup: {
              inline_keyboard: [
                [
                  {
                    text: "Confirm Permanent Delete",
                    callback_data: "delete:confirm"
                  },
                  { text: "Cancel", callback_data: "delete:cancel" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) {
        this.scheduleNotification(res.notificationId);
      }
      return;
    }

    if (command === "/cancel") {
      if (owner.interactionStateJson) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: { interactionStateJson: null },
          notification: {
            chatId: message.chat.id,
            idempotencyKey: `cfg:${updateId}:CANCEL`,
            kind: "SEND_MESSAGE",
            payloadJson: { text: "Cancelled current action." }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      }
      return;
    }

    // Handle multi-turn text input if interactionStateJson.awaiting is active and not expired
    if (owner.interactionStateJson?.awaiting) {
      if (
        owner.interactionStateJson.expiresAtIso &&
        new Date(owner.interactionStateJson.expiresAtIso).getTime() > Date.now()
      ) {
        await this.handleInteractiveTextInput(updateId, owner, message.chat.id, text);
        return;
      }

      // Expired interaction state -> clear transient awaiting fields (preserve walkthrough step)
      const expiredRes = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId: message.chat.id,
          idempotencyKey: `cfg:${updateId}:EXPIRED_STATE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "⏱ <b>That step timed out</b>\n\n" +
              "<i>I cleared it to keep things tidy. Tap a button below or use the menu to continue.</i>",
            replyMarkup: buildHomeInlineKeyboard(true)
          }
        }
      });
      if (!expiredRes.deduplicated) {
        this.scheduleNotification(expiredRes.notificationId);
      }
      return;
    }

    // Friendly fallback for unrecognized text when no interaction is active
    const fallbackRes = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: {},
      notification: {
        chatId: message.chat.id,
        idempotencyKey: `cfg:${updateId}:FALLBACK`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            "✦ <b>QoqerRizz</b>\n\n" +
            "Use the menu below or pick a quick action:\n" +
            "• <b>Start a Conversation</b> — brief me before you message\n" +
            "• <b>My Conversations</b> — pause or resume AI per person\n" +
            "• <b>Settings</b> — switch Review First / Auto-Send &amp; style",
          replyMarkup: buildHomeInlineKeyboard(true)
        }
      }
    });
    if (!fallbackRes.deduplicated) {
      this.scheduleNotification(fallbackRes.notificationId);
    }
  }

  private async handleStart(
    updateId: number,
    message: TelegramMessage
  ): Promise<void> {
    const from = message.from!;
    const displayName = formatDisplayName(from);

    if (this.deps.telegramGateway.setConfigBotCommands) {
      this.deps.waitUntil(
        this.deps.telegramGateway
          .setConfigBotCommands(CONFIG_BOT_COMMANDS)
          .catch(() => {})
      );
    }

    const res = await this.deps.ownerRepo.upsertOnStartAtomically({
      updateId,
      telegramUserId: from.id,
      chatId: message.chat.id,
      username: from.username ?? null,
      displayName,
      buildNotification: (owner) => {
        let notificationText: string;
        let replyMarkup: InlineKeyboardMarkup | ReplyKeyboardMarkup | undefined;

        if (owner.status === "ONBOARDING") {
          if (owner.onboardingStep === "CONSENT_PENDING") {
            notificationText = buildConsentDisclosure(
              this.deps.env.SYNTHETIC_DATA_ONLY
            );
            replyMarkup = {
              inline_keyboard: [
                [{ text: "I Agree & Continue", callback_data: "consent:accept" }]
              ]
            };
          } else {
            notificationText =
              "🎨 <b>Your Default Style</b> · <i>Step 2 of 3</i>\n\nHow do you usually text? Pick a default vibe for new conversations:";
            replyMarkup = buildToneKeyboard();
          }
        } else {
          const modeLabel =
            owner.replyMode === "AUTO"
              ? "Auto-Send <i>(confident replies send automatically)</i>"
              : "Review First <i>(you approve every draft)</i>";
          const statusDot = owner.status === "ACTIVE" ? "🟢" : "🟡";
          notificationText =
            `✦ <b>Welcome back, ${escapeHtml(displayName)}</b>\n\n` +
            `${statusDot} <b>Assistant:</b> ${owner.status === "ACTIVE" ? "Ready" : "Paused"}\n` +
            `🛡 <b>Mode:</b> ${modeLabel}\n` +
            `🎨 <b>Style:</b> ${escapeHtml(owner.defaultNewContactTone)}\n\n` +
            `<i>Use the menu below anytime to Start a Conversation, manage My Conversations, or open Settings.</i>`;
          replyMarkup = buildMainReplyKeyboard();
        }

        return {
          idempotencyKey: `cfg:${updateId}:START`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: notificationText,
            ...(replyMarkup ? { replyMarkup } : {})
          }
        };
      }
    });

    if (res.deduplicated) {
      return;
    }

    if (res.deletedTombstone) {
      await this.deps.telegramGateway.sendConfigMessage({
        chatId: message.chat.id,
        text:
          "Your previous QoqerRizz account was deleted. Would you like to re-register and accept the privacy terms to start fresh?",
        replyMarkup: {
          inline_keyboard: [
            [
              {
                text: "Re-register & Accept Consent",
                callback_data: "reregister:confirm"
              }
            ]
          ]
        }
      });
      return;
    }

    this.scheduleNotification(res.notificationId);

    const savedStep = res.owner ? getSavedWalkthroughStep(res.owner) : null;
    if (res.owner && res.owner.status === "ACTIVE" && savedStep !== null) {
      const connections = await this.deps.connectionRepo.listByOwnerId(res.owner.id);
      const connected = connections.some(isReadyBusinessConnection);
      if (!connected) {
        await this.handleConnectionWalkthroughStep(
          updateId,
          res.owner,
          message.chat.id,
          savedStep
        );
      }
    }
  }

  private async handleStatus(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const connections = await this.deps.connectionRepo.listByOwnerId(owner.id);
    const uncertainCount =
      await this.deps.notificationRepo.countUncertainNotificationsForOwner(
        owner.id
      );

    const connSummary =
      connections.length === 0
        ? "No Telegram connections linked yet. Add QoqerRizz Business in Telegram Settings → Account → Chat Automation."
        : connections
            .map(
              (c) =>
                `• ${c.label ?? c.telegramConnectionId}: ${c.status} (bot ${c.assistantEnabled ? "enabled" : "paused"}, can_reply=${c.rightsJson.canReply}, read_receipts=${c.rightsJson.canReadMessages ? "ON" : "OFF (optional — enable Read messages in Chat Automation)"})`
            )
            .join("\n");

    const uncertainNote =
      uncertainCount > 0
        ? `\n\nNote: ${uncertainCount} earlier notification(s) had uncertain delivery status due to a network/server error.`
        : "";

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: {},
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:STATUS`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          text:
            `QoqerRizz Status:\n` +
            `• Account: ${owner.status} (${owner.onboardingStep})\n` +
            `• Reply Mode: ${owner.replyMode}\n` +
            `• Timing: ${owner.burstWindowSec}s burst / ${owner.maxWaitSec}s max / ${owner.autoPauseOnOwnerReplyMin}m manual pause\n\n` +
            `Connections:\n${connSummary}${uncertainNote}`
        }
      }
    });

    if (!res.deduplicated) {
      this.scheduleNotification(res.notificationId);
    }
  }

  private async handleConnections(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const connections = await this.deps.connectionRepo.listByOwnerId(owner.id);
    const text =
      connections.length === 0
        ? "No Telegram connections linked yet. Connect QoqerRizz in Telegram Settings → Account → Chat Automation."
        : "Your Telegram Business Connections:\n" +
          connections
            .map(
              (c) =>
                `• ${c.label ?? c.telegramConnectionId} — ${c.status} (Assistant: ${c.assistantEnabled ? "ON" : "OFF"}, can_reply: ${c.rightsJson.canReply}, read_receipts: ${c.rightsJson.canReadMessages ? "ON" : "OFF (optional — enable Read messages in Chat Automation)"})`
            )
            .join("\n");

    const replyMarkup: InlineKeyboardMarkup | undefined =
      connections.length > 0
        ? {
            inline_keyboard: connections.map((c) => [
              {
                text: `${c.assistantEnabled ? "Disable" : "Enable"} ${c.label ?? c.telegramConnectionId.slice(0, 12)}`,
                callback_data: `conn:toggle:${c.id}:${c.assistantEnabled ? "0" : "1"}`
              }
            ])
          }
        : undefined;

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: {},
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:CONNECTIONS`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          text,
          ...(replyMarkup ? { replyMarkup } : {})
        }
      }
    });

    if (!res.deduplicated) {
      this.scheduleNotification(res.notificationId);
    }
  }

  private async handleInteractiveTextInput(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    text: string
  ): Promise<void> {
    const awaiting = owner.interactionStateJson!.awaiting;

    if (awaiting === "CUSTOM_TONE") {
      if (text.length < 3 || text.length > 120) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:TONE_ERR`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Please enter a tone description between 3 and 120 characters."
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      if (owner.status === "ONBOARDING") {
        const res = await this.deps.ownerRepo.completeOnboardingAndLinkAtomically({
          updateId,
          ownerId: owner.id,
          defaultNewContactTone: text,
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:ONBOARD_DONE`,
            kind: "SEND_MESSAGE",
            payloadJson: buildOnboardingCompletePayload(text, owner.replyMode)
          }
        });
        if (!res.deduplicated) {
          this.scheduleNotification(res.notificationId);
          this.triggerReplayForConnections(res.linkedConnectionIds);
          await this.sendOptionalProfileOffer(owner.id, chatId);
        }
        return;
      }

      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { defaultNewContactTone: text, interactionStateJson: null },
        auditAction: "OWNER_TONE_UPDATED",
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:TONE_OK`,
          kind: "SEND_MESSAGE",
          payloadJson: { text: `Default tone updated to "${text}".` }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (awaiting === "URGENT_KEYWORDS") {
      const keywords =
        text.toLowerCase() === "clear"
          ? []
          : text
              .split(",")
              .map((k) => k.trim())
              .filter((k) => k.length > 0)
              .slice(0, 20);

      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { urgentKeywords: keywords, interactionStateJson: null },
        auditAction: "OWNER_URGENT_KEYWORDS_UPDATED",
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:KW_OK`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text:
              keywords.length > 0
                ? `Urgency keywords updated: ${keywords.join(", ")}`
                : "Urgency keywords cleared."
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (awaiting === "TIMING_BURST_SEC") {
      const parts = text.split(/\s+/).map((n) => Number.parseInt(n, 10));
      const burst = parts[0];
      const maxWait = parts[1];
      const pauseMin = parts[2];

      const valid =
        parts.length === 3 &&
        burst !== undefined &&
        maxWait !== undefined &&
        pauseMin !== undefined &&
        Number.isInteger(burst) &&
        Number.isInteger(maxWait) &&
        Number.isInteger(pauseMin) &&
        burst >= 3 &&
        burst <= 60 &&
        maxWait >= burst &&
        maxWait <= 300 &&
        pauseMin >= 1 &&
        pauseMin <= 1440;

      if (!valid) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:TIMING_ERR`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Invalid format. Send 3 numbers separated by spaces: <burstSec 3-60> <maxWaitSec >=burst..300> <pauseMin 1-1440>. Example: 12 45 30"
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          burstWindowSec: burst,
          maxWaitSec: maxWait,
          autoPauseOnOwnerReplyMin: pauseMin,
          interactionStateJson: null
        },
        auditAction: "OWNER_TIMING_UPDATED",
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:TIMING_OK`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: `Timing updated: ${burst}s burst, ${maxWait}s max wait, ${pauseMin}m manual pause.`
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (awaiting === "EDIT_DRAFT") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const draftId = owner.interactionStateJson?.draftId;
      if (!draftId || !this.deps.draftGenerationRepo) {
        await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: { interactionStateJson: null },
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:EDIT_DRAFT_MISSING`,
            kind: "SEND_MESSAGE",
            payloadJson: { text: "Edit session is no longer valid." }
          }
        });
        return;
      }

      const trimmed = text.trim();
      if (trimmed.length === 0 || trimmed.length > 4096) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:EDIT_DRAFT_INVALID`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Reply text must be between 1 and 4096 characters. Send replacement text or /cancel."
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const callbackStart = performance.now();
      const res =
        await this.deps.draftGenerationRepo.editAndApproveDraftAtomically({
          updateId,
          ownerId: owner.id,
          draftId,
          editedText: trimmed,
          sourceKey: `draft:${draftId}:edited`,
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:DRAFT_EDIT_APPROVE`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Edited reply approved and queued for delivery."
            }
          }
        });
      const approveDbMs = Math.round(performance.now() - callbackStart);

      if (res.outcome === "DEDUPLICATED") {
        return;
      }

      if (res.outcome === "APPROVED") {
        if (this.deps.outboxDispatcher) {
          this.deps.waitUntil(
            this.deps.outboxDispatcher
              .dispatchWithQueueFallback(res.outboxEventId)
              .catch(() => {})
          );
        } else if (this.deps.outboxQueue) {
          this.deps.waitUntil(
            this.deps.outboxQueue
              .send({ outboxEventId: res.outboxEventId })
              .catch(() => {})
          );
        }
        this.scheduleNotification(res.notificationId);
        console.info(
          JSON.stringify({
            stage: "approval_callback_timing",
            action: "edit_approve",
            outcome: res.outcome,
            approveDbMs,
            totalCallbackMs: Math.round(performance.now() - callbackStart)
          })
        );
        return;
      }

      if (res.outcome === "CANCELLED_INELIGIBLE") {
        this.scheduleNotification(res.notificationId);
        console.info(
          JSON.stringify({
            stage: "approval_callback_timing",
            action: "edit_approve",
            outcome: res.outcome,
            approveDbMs,
            totalCallbackMs: Math.round(performance.now() - callbackStart)
          })
        );
        return;
      }

      if (res.outcome === "ALREADY_RESOLVED") {
        await this.deps.telegramGateway.sendConfigMessage({
          chatId,
          text: res.currentStatus
            ? `This draft is already resolved (${res.currentStatus}).`
            : "Draft not found or not owned by your account."
        });
      }
      return;
    }

    if (awaiting === "BRIEF_GOAL") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const goal = text.trim();
      if (!goal || goal.length > 500) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:BRIEF_GOAL_ERR`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Goal must be 1–500 characters. Send your conversation goal or tap Cancel."
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "BRIEF_STYLE",
            expiresAtIso,
            briefDraft: { goal }
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_STYLE_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              `🎯 <b>New Conversation</b> · <i>Step 2 of 4</i>\n\n` +
              `<b>Goal:</b> ${escapeHtml(goal)}\n\n` +
              `How should QoqerRizz sound? <i>(e.g., "playful, confident, natural")</i>`,
            replyMarkup: buildBriefStepKeyboard("brief:skip:style")
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (awaiting === "BRIEF_STYLE") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const desiredStyle = text.trim();
      const goal = owner.interactionStateJson?.briefDraft?.goal;
      if (!goal) {
        await this.startBriefFlow(updateId, owner, chatId);
        return;
      }
      if (!desiredStyle || desiredStyle.length > 500) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:BRIEF_STYLE_ERR`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Style must be 1–500 characters, or tap Skip."
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "BRIEF_CONTEXT",
            expiresAtIso,
            briefDraft: { goal, desiredStyle }
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_CONTEXT_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "🎯 <b>New Conversation</b> · <i>Step 3 of 4</i>\n\n" +
              "<b>Background</b> <i>(optional)</i>\n" +
              "Any context about how you met or what's going on? <i>(e.g., \"We met at university\")</i>",
            replyMarkup: buildBriefStepKeyboard("brief:skip:context")
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (awaiting === "BRIEF_CONTEXT") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const backgroundContext = text.trim();
      const draft = owner.interactionStateJson?.briefDraft;
      if (!draft?.goal || !draft?.desiredStyle) {
        await this.startBriefFlow(updateId, owner, chatId);
        return;
      }
      if (!backgroundContext || backgroundContext.length > 1000) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:BRIEF_CONTEXT_ERR`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Context must be 1–1000 characters, or tap Skip."
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "BRIEF_BOUNDARIES",
            expiresAtIso,
            briefDraft: { ...draft, backgroundContext }
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_BOUNDARIES_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "🎯 <b>New Conversation</b> · <i>Step 4 of 4</i>\n\n" +
              "<b>Boundaries</b> <i>(optional)</i>\n" +
              "Anything QoqerRizz should avoid? <i>(e.g., \"Don't sound desperate\")</i>",
            replyMarkup: buildBriefStepKeyboard("brief:skip:boundaries")
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (awaiting === "BRIEF_BOUNDARIES") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const boundaries = text.trim();
      const draft = owner.interactionStateJson?.briefDraft;
      if (!draft?.goal || !draft?.desiredStyle || !draft?.backgroundContext) {
        await this.startBriefFlow(updateId, owner, chatId);
        return;
      }
      if (!boundaries || boundaries.length > 1000) {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:BRIEF_BOUNDARIES_ERR`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Boundaries must be 1–1000 characters, or tap Skip."
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      await this.saveAndArmBrief(updateId, owner, chatId, {
        goal: draft.goal,
        desiredStyle: draft.desiredStyle,
        backgroundContext: draft.backgroundContext,
        boundaries
      });
      return;
    }

    if (awaiting === "PROFILE_WIZARD" && owner.interactionStateJson) {
      await this.handleProfileWizardText(
        updateId,
        owner,
        chatId,
        owner.interactionStateJson,
        text
      );
      return;
    }

    if (awaiting === "PROFILE_EDIT_FIELD" && owner.interactionStateJson) {
      await this.handleProfileEditFieldText(
        updateId,
        owner,
        chatId,
        owner.interactionStateJson,
        text
      );
    }
  }

  private async handleCallbackQuery(
    updateId: number,
    query: TelegramCallbackQuery
  ): Promise<void> {
    // Reject inline callbacks or non-private chats
    if (
      query.inline_message_id ||
      !query.message ||
      query.message.chat.type !== "private" ||
      query.from.is_bot
    ) {
      await this.deps.telegramGateway.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "Actions are only allowed in private Bot A chat.",
        showAlert: true
      });
      return;
    }

    const chatId = query.message.chat.id;
    const data = query.data ?? "";

    // Promptly acknowledge callback spinner
    await this.deps.telegramGateway.answerCallbackQuery({
      callbackQueryId: query.id
    });

    if (data === "reregister:confirm") {
      const displayName = formatDisplayName(query.from);
      const res = await this.deps.ownerRepo.reregisterDeletedOwnerAtomically({
        updateId,
        telegramUserId: query.from.id,
        chatId,
        username: query.from.username ?? null,
        displayName,
        consentVersion: DEFAULT_ONBOARDING.currentConsentVersion,
        notification: {
          idempotencyKey: `cfg:${updateId}:REREGISTER`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: "Re-registration confirmed. Step 2 of 2: Choose your default communication tone:",
            replyMarkup: buildToneKeyboard()
          }
        }
      });
      if (!res.deduplicated) {
        this.scheduleNotification(res.notificationId);
      }
      return;
    }

    const owner = await this.deps.ownerRepo.findByTelegramUserId(query.from.id);
    if (!owner || owner.configChatId !== chatId) {
      return;
    }

    if (data === "consent:accept") {
      if (owner.onboardingStep !== "CONSENT_PENDING") {
        // Stale callback button: show current status without mutating state
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {},
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:STALE_CONSENT`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: `Consent was already recorded (status: ${owner.status}).`
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const res = await this.deps.ownerRepo.completeConsentAndAdvanceAtomically({
        updateId,
        ownerId: owner.id,
        consentVersion: DEFAULT_ONBOARDING.currentConsentVersion,
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:TONE_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "🎨 <b>Your Default Style</b> · <i>Step 2 of 3</i>\n\nHow do you usually text? Pick a default vibe for new conversations <i>(you can change this anytime)</i>:",
            replyMarkup: buildToneKeyboard()
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("tone:preset:")) {
      const presetKey = data.slice("tone:preset:".length);
      const tone = TONE_PRESETS[presetKey];
      if (!tone) return;

      if (owner.status === "ONBOARDING") {
        const res = await this.deps.ownerRepo.completeOnboardingAndLinkAtomically({
          updateId,
          ownerId: owner.id,
          defaultNewContactTone: tone,
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:ONBOARD_DONE`,
            kind: "SEND_MESSAGE",
            payloadJson: buildOnboardingCompletePayload(tone, owner.replyMode)
          }
        });
        if (!res.deduplicated) {
          this.scheduleNotification(res.notificationId);
          this.triggerReplayForConnections(res.linkedConnectionIds);
          await this.sendOptionalProfileOffer(owner.id, chatId);
        }
        return;
      }

      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { defaultNewContactTone: tone, interactionStateJson: null },
        auditAction: "OWNER_TONE_UPDATED",
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:TONE_PRESET`,
          kind: "SEND_MESSAGE",
          payloadJson: { text: `Default tone updated to "${tone}".` }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "tone:custom") {
      const expiresAtIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: { awaiting: "CUSTOM_TONE", expiresAtIso }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:ASK_CUSTOM_TONE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: "Send a short description of your preferred communication tone (3–120 characters):"
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "mode:set:AUTO" || data === "mode:set:APPROVAL") {
      const nextMode = data === "mode:set:AUTO" ? "AUTO" : "APPROVAL";
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { replyMode: nextMode },
        auditAction: `OWNER_REPLY_MODE_${nextMode}`,
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:MODE_${nextMode}`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text:
              nextMode === "AUTO"
                ? "Reply mode set to AUTO (opt-in confirmed). Eligible replies will send automatically once AI generation is enabled."
                : "Reply mode set to APPROVAL. All generated replies will require your approval first."
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "settings:timing") {
      const expiresAtIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: { awaiting: "TIMING_BURST_SEC", expiresAtIso }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:ASK_TIMING`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: "Send 3 numbers separated by spaces: <burstSec 3-60> <maxWaitSec >=burst..300> <pauseMin 1-1440>\nExample: 12 45 30"
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "settings:keywords") {
      const expiresAtIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: { awaiting: "URGENT_KEYWORDS", expiresAtIso }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:ASK_KW`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: "Send comma-separated urgency keywords (or send 'clear' to remove all):"
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("draft:approve:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const draftId = data.slice("draft:approve:".length).trim();
      if (!draftId || !this.deps.draftGenerationRepo) return;

      const callbackStart = performance.now();
      const res = await this.deps.draftGenerationRepo.approveDraftAtomically({
        updateId,
        ownerId: owner.id,
        draftId,
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:DRAFT_APPROVE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "✓ <b>Approved</b> — queued for delivery."
          }
        }
      });
      const approveDbMs = Math.round(performance.now() - callbackStart);

      if (res.outcome === "DEDUPLICATED") return;
      if (res.outcome === "APPROVED") {
        if (this.deps.outboxDispatcher) {
          this.deps.waitUntil(
            this.deps.outboxDispatcher
              .dispatchWithQueueFallback(res.outboxEventId)
              .catch(() => {})
          );
        } else if (this.deps.outboxQueue) {
          this.deps.waitUntil(
            this.deps.outboxQueue
              .send({ outboxEventId: res.outboxEventId })
              .catch(() => {})
          );
        }
        this.scheduleNotification(res.notificationId);
        console.info(
          JSON.stringify({
            stage: "approval_callback_timing",
            action: "approve",
            outcome: res.outcome,
            approveDbMs,
            totalCallbackMs: Math.round(performance.now() - callbackStart)
          })
        );
        return;
      }
      if (res.outcome === "CANCELLED_INELIGIBLE") {
        this.scheduleNotification(res.notificationId);
        console.info(
          JSON.stringify({
            stage: "approval_callback_timing",
            action: "approve",
            outcome: res.outcome,
            approveDbMs,
            totalCallbackMs: Math.round(performance.now() - callbackStart)
          })
        );
        return;
      }

      if (res.outcome === "ALREADY_RESOLVED") {
        await this.deps.telegramGateway.sendConfigMessage({
          chatId,
          text: res.currentStatus
            ? `This draft is already resolved (${res.currentStatus}).`
            : "Draft not found or not owned by your account."
        });
      }
      return;
    }

    if (data.startsWith("draft:reject:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const draftId = data.slice("draft:reject:".length).trim();
      if (!draftId || !this.deps.draftGenerationRepo) return;

      const res = await this.deps.draftGenerationRepo.rejectDraftAtomically({
        updateId,
        ownerId: owner.id,
        draftId,
        sourceKey: `draft:${draftId}:rejected`,
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:DRAFT_REJECT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "✕ <b>Draft rejected</b> — no message was sent."
          }
        }
      });

      if (res.outcome === "DEDUPLICATED") return;
      if (res.outcome === "REJECTED") {
        this.scheduleNotification(res.notificationId);
        return;
      }

      if (res.outcome === "ALREADY_RESOLVED") {
        await this.deps.telegramGateway.sendConfigMessage({
          chatId,
          text: res.currentStatus
            ? `This draft is already resolved (${res.currentStatus}).`
            : "Draft not found or not owned by your account."
        });
      }
      return;
    }

    if (data.startsWith("draft:edit:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const draftId = data.slice("draft:edit:".length).trim();
      if (!draftId || !this.deps.draftGenerationRepo) return;

      const expiresAtIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "EDIT_DRAFT",
            draftId,
            expiresAtIso
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:ASK_EDIT_DRAFT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "✎ <b>Edit Draft</b>\n\nSend your replacement reply text <i>(or /cancel to abort)</i>:"
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "conn:verify") {
      await this.handleVerifyConnection(updateId, owner, chatId);
      return;
    }

    if (data.startsWith("conn:step:")) {
      const stepNum = Number.parseInt(data.slice("conn:step:".length), 10);
      if (!Number.isInteger(stepNum) || stepNum < 1 || stepNum > 7) {
        return;
      }
      await this.handleConnectionWalkthroughStep(updateId, owner, chatId, stepNum);
      return;
    }

    if (data.startsWith("conn:toggle:")) {
      const parts = data.split(":");
      const connId = parts[2];
      const flag = parts[3];
      if (!connId || (flag !== "0" && flag !== "1")) return;
      const assistantEnabled = flag === "1";

      const res = await this.deps.connectionRepo.setAssistantEnabledAtomically({
        updateId,
        ownerId: owner.id,
        connectionId: connId,
        assistantEnabled,
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:CONN_TOGGLE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: assistantEnabled
              ? "Assistant enabled for that connection."
              : "Assistant disabled for that connection."
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("conn:reactivate:")) {
      const tgConnId = data.slice("conn:reactivate:".length);
      if (!tgConnId) return;

      const res =
        await this.deps.connectionRepo.reactivatePendingConnectionAtomically({
          updateId,
          ownerId: owner.id,
          telegramConnectionId: tgConnId,
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:CONN_REACTIVATE`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: `Connection ${tgConnId} has been reactivated.`
            }
          }
        });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("conn:keep_disabled:")) {
      const tgConnId = data.slice("conn:keep_disabled:".length);
      if (!tgConnId) return;

      const res =
        await this.deps.connectionRepo.rejectPendingReactivationAtomically({
          updateId,
          ownerId: owner.id,
          telegramConnectionId: tgConnId,
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:CONN_KEEP_DISABLED`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Connection remains suppressed. No messages will be processed."
            }
          }
        });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "nav:home") {
      await this.handleHome(updateId, owner, chatId);
      return;
    }

    if (data === "settings:home") {
      await this.handleSettings(updateId, owner, chatId);
      return;
    }

    if (data === "help:show") {
      await this.handleHelp(updateId, owner, chatId);
      return;
    }

    if (data === "privacy:delete") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: null },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:DELETE_PROMPT_CB`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text:
              "Are you sure you want to permanently delete all your QoqerRizz data (profile, contacts, messages, drafts, and connections)? This cannot be undone.",
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "Confirm Permanent Delete", callback_data: "delete:confirm" },
                  { text: "Cancel", callback_data: "delete:cancel" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "contacts:list") {
      await this.handleContacts(updateId, owner, chatId);
      return;
    }

    if (data.startsWith("profile:")) {
      await this.handleProfileCallback(updateId, owner, chatId, data);
      return;
    }

    if (data.startsWith("contact:takeover:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const contactId = data.slice("contact:takeover:".length);
      if (!contactId || !this.deps.contactControlRepo) return;

      const res =
        await this.deps.contactControlRepo.setContactManualTakeoverAtomically({
          updateId,
          ownerId: owner.id,
          contactId,
          chatId
        });

      if (res.outcome === "DEDUPLICATED") {
        return;
      }

      this.scheduleNotification(res.notificationId);

      for (const outboxEventId of res.outboxEventIds) {
        if (this.deps.outboxDispatcher) {
          this.deps.waitUntil(
            this.deps.outboxDispatcher.dispatchWithQueueFallback(outboxEventId)
          );
        } else if (this.deps.outboxQueue) {
          this.deps.waitUntil(
            this.deps.outboxQueue.send({ outboxEventId }).catch(() => {})
          );
        }
      }
      return;
    }

    if (data.startsWith("contact:resume:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const contactId = data.slice("contact:resume:".length);
      if (!contactId || !this.deps.contactControlRepo) return;

      const res =
        await this.deps.contactControlRepo.resumeContactAiAtomically({
          updateId,
          ownerId: owner.id,
          contactId,
          chatId
        });

      if (res.outcome === "DEDUPLICATED") {
        return;
      }

      this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "brief:start") {
      await this.startBriefFlow(updateId, owner, chatId);
      return;
    }

    if (data === "brief:cancel_draft") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: null },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_DRAFT_CANCEL`,
          kind: "SEND_MESSAGE",
          payloadJson: { text: "Conversation brief setup cancelled." }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("brief:disarm:")) {
      const briefId = data.slice("brief:disarm:".length);
      await this.cancelArmedBrief(updateId, owner, chatId, briefId || undefined);
      return;
    }

    if (data.startsWith("brief:confirm:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const briefId = data.slice("brief:confirm:".length);
      if (!briefId || !this.deps.briefRepo) return;

      const res = await this.deps.briefRepo.confirmBriefCandidateAtomically({
        updateId,
        ownerId: owner.id,
        briefId,
        chatId
      });

      if (res.outcome === "DEDUPLICATED") {
        return;
      }

      this.scheduleNotification(res.notificationId);

      if (res.outcome === "ACTIVATED" && res.resumedOutboxEventId) {
        if (this.deps.outboxDispatcher) {
          this.deps.waitUntil(
            this.deps.outboxDispatcher.dispatchWithQueueFallback(
              res.resumedOutboxEventId
            )
          );
        } else if (this.deps.outboxQueue) {
          this.deps.waitUntil(
            this.deps.outboxQueue
              .send({ outboxEventId: res.resumedOutboxEventId })
              .catch(() => {})
          );
        }
      }
      return;
    }

    if (data.startsWith("brief:decline:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const briefId = data.slice("brief:decline:".length);
      if (!briefId || !this.deps.briefRepo) return;

      const res = await this.deps.briefRepo.declineBriefCandidateAtomically({
        updateId,
        ownerId: owner.id,
        briefId,
        chatId
      });

      if (res.outcome === "DEDUPLICATED") {
        return;
      }

      this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("brief:goal:")) {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const presetKey = data.slice("brief:goal:".length);
      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();

      if (presetKey === "custom") {
        const res = await this.deps.ownerRepo.updateSettingsAtomically({
          updateId,
          ownerId: owner.id,
          patch: {
            interactionStateJson: { awaiting: "BRIEF_GOAL", expiresAtIso }
          },
          notification: {
            chatId,
            idempotencyKey: `cfg:${updateId}:BRIEF_CUSTOM_GOAL`,
            kind: "SEND_MESSAGE",
            payloadJson: {
              text: "Send your custom conversation goal (e.g., \"Invite her for coffee this weekend\"):"
            }
          }
        });
        if (!res.deduplicated) this.scheduleNotification(res.notificationId);
        return;
      }

      const goal = BRIEF_GOAL_PRESETS[presetKey];
      if (!goal) return;

      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "BRIEF_STYLE",
            expiresAtIso,
            briefDraft: { goal }
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_STYLE_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              `🎯 <b>New Conversation</b> · <i>Step 2 of 4</i>\n\n` +
              `<b>Goal:</b> ${escapeHtml(goal)}\n\n` +
              `How should QoqerRizz sound? <i>(e.g., "playful, confident, natural")</i>`,
            replyMarkup: buildBriefStepKeyboard("brief:skip:style")
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "brief:skip:style") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const goal = owner.interactionStateJson?.briefDraft?.goal;
      if (!goal) {
        await this.startBriefFlow(updateId, owner, chatId);
        return;
      }
      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "BRIEF_CONTEXT",
            expiresAtIso,
            briefDraft: {
              goal,
              desiredStyle: owner.defaultNewContactTone || "natural, warm, confident"
            }
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_CONTEXT_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "🎯 <b>New Conversation</b> · <i>Step 3 of 4</i>\n\n" +
              "<b>Background</b> <i>(optional)</i>\n" +
              "Any context about how you met or what's going on? <i>(e.g., \"We met at university\")</i>",
            replyMarkup: buildBriefStepKeyboard("brief:skip:context")
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "brief:skip:context") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const draft = owner.interactionStateJson?.briefDraft;
      if (!draft?.goal || !draft?.desiredStyle) {
        await this.startBriefFlow(updateId, owner, chatId);
        return;
      }
      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: {
            awaiting: "BRIEF_BOUNDARIES",
            expiresAtIso,
            briefDraft: {
              ...draft,
              backgroundContext: "None specified"
            }
          }
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_BOUNDARIES_PROMPT`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "🎯 <b>New Conversation</b> · <i>Step 4 of 4</i>\n\n" +
              "<b>Boundaries</b> <i>(optional)</i>\n" +
              "Anything QoqerRizz should avoid? <i>(e.g., \"Don't sound desperate\")</i>",
            replyMarkup: buildBriefStepKeyboard("brief:skip:boundaries")
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "brief:skip:boundaries") {
      if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
        return;
      }
      const draft = owner.interactionStateJson?.briefDraft;
      if (!draft?.goal || !draft?.desiredStyle || !draft?.backgroundContext) {
        await this.startBriefFlow(updateId, owner, chatId);
        return;
      }
      await this.saveAndArmBrief(updateId, owner, chatId, {
        goal: draft.goal,
        desiredStyle: draft.desiredStyle,
        backgroundContext: draft.backgroundContext,
        boundaries: "Respectful, never pushy"
      });
      return;
    }

    if (data === "delete:cancel") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:DELETE_CANCEL`,
          kind: "SEND_MESSAGE",
          payloadJson: { text: "Data deletion cancelled." }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "delete:confirm") {
      const res = await this.deps.ownerRepo.deleteOwnerDataAtomically({
        updateId,
        ownerId: owner.id
      });
      if (!res.deduplicated && res.deleted && res.receiptId) {
        this.deps.waitUntil(
          this.deps.notificationDispatcher.dispatchDeletionReceipt(res.receiptId)
        );
      }
    }
  }

  private async handleVerifyConnection(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const connections = await this.deps.connectionRepo.listByOwnerId(owner.id);

    const readyConn = connections.find(isReadyBusinessConnection);

    let text: string;
    let replyMarkup: InlineKeyboardMarkup | undefined;

    if (readyConn) {
      const modeLabel =
        owner.replyMode === "AUTO"
          ? "Auto-Send <i>(confident replies send automatically)</i>"
          : "Review First <i>(recommended — I'll send you drafts to approve first)</i>";
      const readReceiptsLine = readyConn.rightsJson.canReadMessages
        ? `• <b>Read Receipts:</b> Enabled\n`
        : `• <b>Read Receipts:</b> Unavailable <i>(optional — turn on <b>Read messages</b> in Telegram <b>Settings → Account → Chat Automation</b> and tap <b>Save</b> to enable automatic read receipts; QoqerRizz can still reply without it)</i>\n`;
      text =
        `🟢 <b>You're all set!</b> · <i>Step 8 of 8</i>\n\n` +
        `• <b>Telegram:</b> Connected\n` +
        `• <b>Reply Mode:</b> ${modeLabel}\n` +
        readReceiptsLine +
        `\n` +
        `<b>What happens next:</b>\n` +
        `1. Tap <b>Start a Conversation</b> to set your goal &amp; vibe <i>(optional)</i>\n` +
        `2. Send the opening message in Telegram yourself\n` +
        `3. When they reply, QoqerRizz handles the response in your chosen mode.`;
      replyMarkup = {
        inline_keyboard: [
          [
            { text: "Start a Conversation", callback_data: "brief:start" },
            { text: "My Conversations", callback_data: "contacts:list" }
          ],
          [{ text: "Home", callback_data: "nav:home" }]
        ]
      };
    } else if (connections.length === 0) {
      text =
        `🟡 <b>No Telegram connection found yet</b>\n\n` +
        `Make sure you added QoqerRizz Business in Telegram <b>Settings → Account → Chat Automation</b> <i>(or Settings → Chat Automation)</i>, enabled <b>Reply to messages</b>, and tapped <b>Save</b>.\n\n` +
        `<i>Tap Try Again once saved, or step back through the walkthrough.</i>`;
      replyMarkup = {
        inline_keyboard: [
          [{ text: "✓ Try Again", callback_data: "conn:verify" }],
          [
            { text: "← Back to Step 7", callback_data: "conn:step:7" },
            { text: "Restart Setup", callback_data: "conn:step:1" }
          ],
          [{ text: "Home", callback_data: "nav:home" }]
        ]
      };
    } else {
      const missingPermission = connections.find(
        (c) => c.isEnabled && !c.rightsJson.canReply
      );
      if (missingPermission) {
        text =
          `🟡 <b>Permission needed: Reply to messages</b>\n\n` +
          `Your Telegram account is linked, but <b>Reply to messages</b> is off.\n\n` +
          `Open Telegram <b>Settings → Account → Chat Automation</b> <i>(or Settings → Chat Automation)</i>, turn on <b>Reply to messages</b>, and tap <b>Save</b>.`;
      } else {
        const disabledInBot = connections.some(
          (c) => c.isEnabled && c.status === "ACTIVE" && !c.assistantEnabled
        );
        text = disabledInBot
          ? `🟡 <b>Assistant is paused for this connection</b>\n\nUse /connections to enable it, then tap Try Again.`
          : `🟡 <b>Connection is inactive in Telegram</b>\n\nOpen Telegram <b>Settings → Account → Chat Automation</b> <i>(or Settings → Chat Automation)</i>, make sure QoqerRizz Business is enabled and saved, then tap Try Again.`;
      }
      replyMarkup = {
        inline_keyboard: [
          [{ text: "✓ Try Again", callback_data: "conn:verify" }],
          [
            { text: "← Back to Step 7", callback_data: "conn:step:7" },
            { text: "Restart Setup", callback_data: "conn:step:1" }
          ],
          [{ text: "Home", callback_data: "nav:home" }]
        ]
      };
    }

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: readyConn
        ? { interactionStateJson: withWalkthroughStep(owner, null) }
        : {},
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:CONN_VERIFY`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text,
          ...(replyMarkup ? { replyMarkup } : {})
        }
      }
    });

    if (!res.deduplicated) {
      this.scheduleNotification(res.notificationId);
    }
  }

  private async handleConnectionWalkthroughStep(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    step: number
  ): Promise<void> {
    let businessBotUsername: string | null = null;
    if (step === 5 && this.deps.telegramGateway.getBusinessBotUsername) {
      businessBotUsername = await this.deps.telegramGateway
        .getBusinessBotUsername()
        .catch(() => null);
    }

    const payload = buildConnectionWalkthroughStep(step, businessBotUsername);
    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: withWalkthroughStep(owner, step) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:CONN_STEP_${step}`,
        kind: "SEND_MESSAGE",
        payloadJson: payload
      }
    });

    if (!res.deduplicated) {
      this.scheduleNotification(res.notificationId);
    }
  }

  private triggerReplayForConnections(telegramConnectionIds: string[]): void {
    for (const tgConnId of telegramConnectionIds) {
      this.deps.waitUntil(
        this.deps.pendingReplayService.replayForConnection({
          telegramConnectionId: tgConnId,
          businessBotId: this.deps.env.BUSINESS_BOT_ID
        })
      );
    }
  }

  private async requireConnectedTelegram(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<boolean> {
    if (owner.status === "ONBOARDING") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:ONBOARDING_REQUIRED`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "Please finish onboarding first using /start."
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return false;
    }

    if (owner.status !== "ACTIVE") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:OWNER_PAUSED_REQUIRED`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "🟡 <b>QoqerRizz Is Paused</b>\n\n" +
              "Tap /resume or open <b>Home</b> to resume your assistant first.",
            replyMarkup: {
              inline_keyboard: [[{ text: "Home", callback_data: "nav:home" }]]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return false;
    }

    const connections = await this.deps.connectionRepo.listByOwnerId(owner.id);
    if (connections.some(isReadyBusinessConnection)) {
      return true;
    }

    const savedStep = getSavedWalkthroughStep(owner);
    const missingPermission = connections.some(
      (c) =>
        c.isEnabled &&
        (!c.rightsJson.canReply || c.status === "INSUFFICIENT_PERMISSIONS")
    );
    const disabledInBot = connections.some(
      (c) => c.isEnabled && c.status === "ACTIVE" && !c.assistantEnabled
    );

    let text: string;
    let replyMarkup: InlineKeyboardMarkup;

    if (missingPermission) {
      text =
        `🟡 <b>Reply Permission Needed</b>\n\n` +
        `Your Telegram account is linked, but <b>Reply to messages</b> is turned off.\n\n` +
        `Open Telegram <b>Settings → Account → Chat Automation</b>, turn on <b>Reply to messages</b>, tap <b>Save</b>, and verify below.`;
      replyMarkup = {
        inline_keyboard: [
          [{ text: "✓ Verify Connection", callback_data: "conn:verify" }],
          [
            ...(savedStep !== null
              ? [{ text: `▶ Resume Setup (${savedStep}/8)`, callback_data: `conn:step:${savedStep}` }]
              : [{ text: "Connect Telegram", callback_data: "conn:step:1" }]),
            { text: "Home", callback_data: "nav:home" }
          ]
        ]
      };
    } else if (disabledInBot) {
      text =
        `🟡 <b>Assistant Is Paused</b>\n\n` +
        `Your Telegram connection is currently paused in QoqerRizz. Use /connections to turn it back on, or verify below.`;
      replyMarkup = {
        inline_keyboard: [
          [{ text: "✓ Verify Connection", callback_data: "conn:verify" }],
          [{ text: "Home", callback_data: "nav:home" }]
        ]
      };
    } else if (connections.length > 0) {
      text =
        `🟡 <b>Telegram Reconnection Required</b>\n\n` +
        `Your Telegram connection was disconnected or revoked. Reconnect your account to continue using conversations and drafts.`;
      replyMarkup = {
        inline_keyboard: [
          [
            savedStep !== null
              ? { text: `▶ Resume Setup (${savedStep}/8)`, callback_data: `conn:step:${savedStep}` }
              : { text: "Connect Telegram", callback_data: "conn:step:1" }
          ],
          [
            { text: "✓ Verify Connection", callback_data: "conn:verify" },
            { text: "Home", callback_data: "nav:home" }
          ]
        ]
      };
    } else {
      text =
        `🔗 <b>Connect Your Telegram First</b>\n\n` +
        `Before you start using QoqerRizz, connect your Telegram account. This lets QoqerRizz receive your eligible messages and prepare replies for you.`;
      replyMarkup = {
        inline_keyboard: [
          [
            savedStep !== null
              ? { text: `▶ Resume Setup (${savedStep}/8)`, callback_data: `conn:step:${savedStep}` }
              : { text: "Connect Telegram", callback_data: "conn:step:1" }
          ],
          [
            ...(savedStep !== null
              ? [{ text: "Connect Telegram", callback_data: "conn:step:1" }]
              : []),
            { text: "Home", callback_data: "nav:home" }
          ]
        ]
      };
    }

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:CONN_REQUIRED`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text,
          replyMarkup
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
    return false;
  }

  private async startBriefFlow(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
      return;
    }
    if (!this.deps.briefRepo) {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_UNAVAILABLE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: "Conversation briefs are not enabled in this environment."
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (owner.status === "ONBOARDING") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:BRIEF_ONBOARDING`,
          kind: "SEND_MESSAGE",
          payloadJson: { text: "Please finish onboarding first using /start." }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: null },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:BRIEF_START`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            "🎯 <b>New Conversation</b> · <i>Step 1 of 4</i>\n\n" +
            "What's your goal for this conversation?",
          replyMarkup: buildBriefGoalKeyboard()
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async cancelArmedBrief(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    briefId?: string
  ): Promise<void> {
    if (!this.deps.briefRepo) {
      return;
    }

    const cancelled = await this.deps.briefRepo.cancelArmedBriefAtomically({
      ownerId: owner.id,
      ...(briefId ? { briefId } : {})
    });

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: null },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:BRIEF_DISARM`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          text: cancelled.cancelled
            ? "Armed conversation brief cancelled."
            : "No active armed conversation brief found to cancel."
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async saveAndArmBrief(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    draft: {
      goal: string;
      desiredStyle: string;
      backgroundContext: string;
      boundaries: string;
    }
  ): Promise<void> {
    if (!this.deps.briefRepo) {
      return;
    }

    const armed = await this.deps.briefRepo.armBriefAtomically({
      ownerId: owner.id,
      goal: draft.goal,
      desiredStyle: draft.desiredStyle,
      backgroundContext: draft.backgroundContext,
      boundaries: draft.boundaries
    });

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: null },
      auditAction: "CONVERSATION_BRIEF_ARMED",
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:BRIEF_ARMED`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            `🎯 <b>Wingman Ready</b> <i>(valid 24h)</i>\n\n` +
            `• <b>Goal:</b> ${escapeHtml(armed.goal)}\n` +
            `• <b>Style:</b> ${escapeHtml(armed.desiredStyle)}\n` +
            `• <b>Context:</b> ${escapeHtml(armed.backgroundContext)}\n` +
            `• <b>Boundaries:</b> ${escapeHtml(armed.boundaries)}\n\n` +
            `<i>Open Telegram and send your first message to the person. I'll ask you to confirm before activating this brief.</i>`,
          replyMarkup: {
            inline_keyboard: [
              [
                {
                  text: "Cancel Brief",
                  callback_data: `brief:disarm:${armed.id}`
                },
                { text: "Home", callback_data: "nav:home" }
              ]
            ]
          }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async handleContacts(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    if (!(await this.requireConnectedTelegram(updateId, owner, chatId))) {
      return;
    }
    if (!this.deps.contactControlRepo) {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:CONTACTS_UNAVAILABLE`,
          kind: "SEND_MESSAGE",
          payloadJson: { text: "Contact controls are not enabled in this environment." }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    const contactsList = await this.deps.contactControlRepo.listContactsForOwner(
      owner.id,
      10
    );

    if (contactsList.length === 0) {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:CONTACTS_EMPTY`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text:
              "💬 <b>My Conversations</b>\n\n" +
              "<i>No contacts yet. Once you receive or send a Telegram Business message, contacts will appear here.</i>",
            replyMarkup: {
              inline_keyboard: [[{ text: "Home", callback_data: "nav:home" }]]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    const formatContactLabel = (c: {
      displayName: string | null;
      username: string | null;
    }) => {
      const name = c.displayName?.trim();
      const handle = c.username?.trim();
      if (name && handle) return `${name} (@${handle})`;
      if (name) return name;
      if (handle) return `@${handle}`;
      return "Unnamed contact";
    };

    const lines = contactsList.map((c, idx) => {
      const label = escapeHtml(formatContactLabel(c));
      const stateLabel = c.isPaused ? "🟡 Manual Takeover" : "🟢 AI Active";
      return `${idx + 1}. <b>${label}</b> — ${stateLabel}`;
    });

    const keyboardRows = contactsList.map((c) => {
      const label = formatContactLabel(c);
      return c.isPaused
        ? [{ text: `Resume AI: ${label}`, callback_data: `contact:resume:${c.id}` }]
        : [{ text: `Manual Takeover: ${label}`, callback_data: `contact:takeover:${c.id}` }];
    });
    keyboardRows.push([{ text: "Home", callback_data: "nav:home" }]);

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:CONTACTS_LIST`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            `💬 <b>My Conversations</b>\n\n` +
            lines.join("\n") +
            `\n\n<i>Tap a contact below to switch between AI Active and Manual Takeover:</i>`,
          replyMarkup: { inline_keyboard: keyboardRows }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async handleHome(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const connections = await this.deps.connectionRepo.listByOwnerId(owner.id);
    const connected = connections.some(isReadyBusinessConnection);
    const savedStep = connected ? null : getSavedWalkthroughStep(owner);
    const modeLabel =
      owner.replyMode === "AUTO"
        ? "Auto-Send (sends confident replies automatically)"
        : "Review First (you approve every draft)";

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:HOME`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            `✦ <b>QoqerRizz Home</b>\n\n` +
            `${connected ? "🟢" : "🟡"} <b>Telegram:</b> ${connected ? "Connected" : "Not connected yet"}\n` +
            `${owner.status === "ACTIVE" ? "🟢" : "🟡"} <b>Assistant:</b> ${owner.status === "ACTIVE" ? "Ready" : "Paused"}\n` +
            `🛡 <b>Reply Mode:</b> ${modeLabel}\n` +
            `🎨 <b>Default Style:</b> ${escapeHtml(owner.defaultNewContactTone)}` +
            (connected
              ? ""
              : savedStep !== null
                ? `\n\n<i>Telegram setup paused at <b>Step ${savedStep} of 8</b> — tap Resume Setup below to continue.</i>`
                : "\n\n<i>Your profile is saved — tap <b>Connect Telegram</b> below to finish linking your account.</i>"),
          replyMarkup: buildHomeInlineKeyboard(connected, savedStep)
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async handleSettings(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const modeLabel =
      owner.replyMode === "AUTO"
        ? "Auto-Send (opt-in — sends confident replies automatically)"
        : "Review First (default — you approve every reply)";
    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:SETTINGS`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            `⚙️ <b>Settings</b>\n\n` +
            `🛡 <b>Reply Mode:</b> ${modeLabel}\n` +
            `🎨 <b>Default Style:</b> ${escapeHtml(owner.defaultNewContactTone)}\n` +
            `⏱ <b>Reply Timing:</b> ${owner.burstWindowSec}s wait · max ${owner.maxWaitSec}s\n` +
            `⚡ <b>Urgency Keywords:</b> ${owner.urgentKeywords.length > 0 ? escapeHtml(owner.urgentKeywords.join(", ")) : "none"}`,
          replyMarkup: buildSettingsKeyboard(owner)
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async handleHelp(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:HELP`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text:
            "✦ <b>How QoqerRizz Works</b>\n\n" +
            "1. <b>Start a Conversation</b> — brief me on your goal, style &amp; boundaries <i>(optional)</i>\n" +
            "2. <b>Send the first message</b> in Telegram as yourself\n" +
            "3. <b>Review or Auto-Send</b> — I draft natural replies when they text back\n" +
            "4. <b>Manual Takeover</b> — if you reply manually, AI pauses for that person until you tap <b>Resume AI</b>\n\n" +
            "<b>Shortcuts</b> <i>(optional — menu buttons do everything)</i>\n" +
            "• /start — Home &amp; account status\n" +
            "• /prepare — Start a Conversation brief\n" +
            "• /contacts — My Conversations &amp; AI control\n" +
            "• /settings — Reply mode, style &amp; connection\n" +
            "• /help — This guide",
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "Start a Conversation", callback_data: "brief:start" },
                { text: "My Conversations", callback_data: "contacts:list" }
              ],
              [
                { text: "Settings", callback_data: "settings:home" },
                { text: "Home", callback_data: "nav:home" }
              ]
            ]
          }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async sendOptionalProfileOffer(
    ownerId: string,
    chatId: number
  ): Promise<void> {
    if (!this.deps.personalityRepo) return;
    const existing = await this.deps.personalityRepo.getActiveProfile(ownerId);
    if (existing && hasAnyOwnerProfileData(extractOwnerIdentityProfile(existing))) {
      return;
    }
    await this.deps.telegramGateway
      .sendConfigMessage({
        chatId,
        parseMode: "HTML",
        text:
          "✨ <b>Want Qoqer to understand you better?</b>\n\n" +
          "Personalization is completely optional and takes about two minutes. You can skip any question or update it later in <b>Settings → My Profile</b>.",
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "Set Up My Profile", callback_data: "profile:wizard:start" },
              { text: "Skip for Now", callback_data: "profile:wizard:skip_offer" }
            ]
          ]
        }
      })
      .catch(() => {});
  }

  private findNextWizardField(
    profile: OwnerIdentityProfile,
    skippedKeys: string[]
  ) {
    const skipped = new Set(skippedKeys);
    return OWNER_PROFILE_FIELDS.find(
      (f) => profile[f.key] === undefined && !skipped.has(f.key)
    );
  }

  private async handleProfileCallback(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    data: string
  ): Promise<void> {
    if (!this.deps.personalityRepo) {
      await this.deps.telegramGateway.sendConfigMessage({
        chatId,
        text: "Profile management is not available right now."
      });
      return;
    }

    if (data === "profile:view") {
      await this.handleProfileView(updateId, owner, chatId);
      return;
    }

    if (data.startsWith("profile:section:")) {
      const section = data.slice("profile:section:".length) as
        | "basic"
        | "personality"
        | "context";
      if (section === "basic" || section === "personality" || section === "context") {
        await this.handleProfileSection(updateId, owner, chatId, section);
      }
      return;
    }

    if (data === "profile:wizard:start") {
      const existing = await this.deps.personalityRepo.getActiveProfile(owner.id);
      const profile = extractOwnerIdentityProfile(existing);
      await this.advanceProfileWizard(updateId, owner, chatId, profile, []);
      return;
    }

    if (data === "profile:wizard:skip_step") {
      const state = owner.interactionStateJson;
      const currentKey = state?.profileWizardField;
      const skipped = [...(state?.profileWizardSkipped ?? [])];
      if (currentKey && !skipped.includes(currentKey)) {
        skipped.push(currentKey);
      }
      const existing = await this.deps.personalityRepo.getActiveProfile(owner.id);
      const profile = extractOwnerIdentityProfile(existing);
      await this.advanceProfileWizard(updateId, owner, chatId, profile, skipped);
      return;
    }

    if (data === "profile:wizard:skip_offer") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_OFFER_SKIP`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "No problem! You can set up or edit your personal profile anytime in <b>Settings → My Profile</b>."
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "profile:wizard:cancel") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_WIZARD_CANCEL`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "Profile setup paused. Any answers you already saved are kept safely.",
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "My Profile", callback_data: "profile:view" },
                  { text: "Home", callback_data: "nav:home" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("profile:edit:")) {
      const key = data.slice("profile:edit:".length) as OwnerProfileFieldKey;
      const valid = OWNER_PROFILE_FIELDS.some((f) => f.key === key);
      if (!valid) return;
      const meta = getOwnerProfileFieldMeta(key);
      const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {
          interactionStateJson: withTransientInteractionState(owner, {
            awaiting: "PROFILE_EDIT_FIELD",
            profileEditField: key,
            expiresAtIso
          })
        },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_EDIT_${key}`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: `✏️ <b>Edit ${escapeHtml(meta.label)}</b>\n\n${escapeHtml(meta.question)}\n<i>${escapeHtml(meta.example)}</i>`,
            replyMarkup: {
              inline_keyboard: [
                [{ text: "Cancel", callback_data: "profile:view" }]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data.startsWith("profile:clear_field:")) {
      const key = data.slice("profile:clear_field:".length) as OwnerProfileFieldKey;
      const valid = OWNER_PROFILE_FIELDS.some((f) => f.key === key);
      if (!valid) return;
      const meta = getOwnerProfileFieldMeta(key);
      const existing = await this.deps.personalityRepo.getActiveProfile(owner.id);
      const profile = extractOwnerIdentityProfile(existing);
      delete profile[key];
      const payload = buildOwnerProfilePersistencePayload(profile);
      await this.deps.personalityRepo.saveOwnerProfileAtomically({
        ownerId: owner.id,
        ...payload,
        auditAction: "OWNER_PROFILE_FIELD_CLEARED"
      });
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_CLEAR_${key}`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: `✓ Cleared <b>${escapeHtml(meta.label)}</b>.`,
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: `Back to Section`, callback_data: `profile:section:${meta.section}` },
                  { text: "My Profile", callback_data: "profile:view" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "profile:clear_all:ask") {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_CLEAR_ALL_ASK`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "Are you sure you want to clear your entire personal profile? This cannot be undone.",
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "Yes, Clear Profile", callback_data: "profile:clear_all:confirm" },
                  { text: "Cancel", callback_data: "profile:view" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    if (data === "profile:clear_all:confirm") {
      const cleared = buildOwnerProfilePersistencePayload({});
      await this.deps.personalityRepo.saveOwnerProfileAtomically({
        ownerId: owner.id,
        ...cleared,
        auditAction: "OWNER_PROFILE_CLEARED"
      });
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_CLEAR_ALL_OK`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "✓ Your personal profile has been cleared.",
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "Set Up My Profile", callback_data: "profile:wizard:start" },
                  { text: "Settings", callback_data: "settings:home" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
    }
  }

  private async handleProfileView(
    updateId: number,
    owner: OwnerRecord,
    chatId: number
  ): Promise<void> {
    const existing = await this.deps.personalityRepo!.getActiveProfile(owner.id);
    const profile = extractOwnerIdentityProfile(existing);
    const lines = OWNER_PROFILE_FIELDS.filter((f) => profile[f.key] !== undefined).map(
      (f) => `• <b>${escapeHtml(f.label)}:</b> ${escapeHtml(String(profile[f.key]))}`
    );

    const bodyText =
      lines.length > 0
        ? `👤 <b>My Profile</b>\n\n${lines.join("\n")}`
        : "👤 <b>My Profile</b>\n\n<i>No personal details saved yet. Everything is optional.</i>";

    const hasMissing = OWNER_PROFILE_FIELDS.some((f) => profile[f.key] === undefined);
    const keyboard: InlineKeyboardMarkup["inline_keyboard"] = [
      [
        { text: "Basic Identity", callback_data: "profile:section:basic" },
        { text: "Personality & Style", callback_data: "profile:section:personality" }
      ],
      [{ text: "Context & Boundaries", callback_data: "profile:section:context" }]
    ];
    if (hasMissing) {
      keyboard.push([{ text: "Complete Missing Questions", callback_data: "profile:wizard:start" }]);
    }
    if (lines.length > 0) {
      keyboard.push([{ text: "Clear Entire Profile", callback_data: "profile:clear_all:ask" }]);
    }
    keyboard.push([
      { text: "Settings", callback_data: "settings:home" },
      { text: "Home", callback_data: "nav:home" }
    ]);

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:PROFILE_VIEW`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text: bodyText,
          replyMarkup: { inline_keyboard: keyboard }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async handleProfileSection(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    section: "basic" | "personality" | "context"
  ): Promise<void> {
    const existing = await this.deps.personalityRepo!.getActiveProfile(owner.id);
    const profile = extractOwnerIdentityProfile(existing);
    const fields = OWNER_PROFILE_FIELDS.filter((f) => f.section === section);
    const title =
      section === "basic"
        ? "Basic Identity"
        : section === "personality"
          ? "Personality & Style"
          : "Context & Boundaries";

    const lines = fields.map((f) => {
      const val = profile[f.key];
      return `• <b>${escapeHtml(f.label)}:</b> ${val !== undefined ? escapeHtml(String(val)) : "<i>Not set</i>"}`;
    });

    const keyboard: InlineKeyboardMarkup["inline_keyboard"] = fields.map((f) => {
      const row = [{ text: `Edit ${f.label}`, callback_data: `profile:edit:${f.key}` }];
      if (profile[f.key] !== undefined) {
        row.push({ text: "Clear", callback_data: `profile:clear_field:${f.key}` });
      }
      return row;
    });
    keyboard.push([
      { text: "My Profile", callback_data: "profile:view" },
      { text: "Home", callback_data: "nav:home" }
    ]);

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:PROFILE_SEC_${section}`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text: `👤 <b>${title}</b>\n\n${lines.join("\n")}`,
          replyMarkup: { inline_keyboard: keyboard }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async advanceProfileWizard(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    profile: OwnerIdentityProfile,
    skippedKeys: string[]
  ): Promise<void> {
    const nextField = this.findNextWizardField(profile, skippedKeys);
    if (!nextField) {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: { interactionStateJson: clearTransientInteractionState(owner) },
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_WIZARD_DONE`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            parseMode: "HTML",
            text: "✓ <b>Profile Setup Complete!</b>\n\nQoqer will use what you shared naturally. You can edit or clear any detail anytime in <b>Settings → My Profile</b>.",
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "View My Profile", callback_data: "profile:view" },
                  { text: "Home", callback_data: "nav:home" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: {
        interactionStateJson: withTransientInteractionState(owner, {
          awaiting: "PROFILE_WIZARD",
          profileWizardField: nextField.key,
          profileWizardSkipped: skippedKeys,
          expiresAtIso
        })
      },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:PROFILE_Q_${nextField.key}`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text: `👤 <b>${escapeHtml(nextField.label)}</b>\n\n${escapeHtml(nextField.question)}\n<i>${escapeHtml(nextField.example)}</i>`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "Skip Question", callback_data: "profile:wizard:skip_step" },
                { text: "Cancel", callback_data: "profile:wizard:cancel" }
              ]
            ]
          }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }

  private async handleProfileWizardText(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    state: NonNullable<OwnerRecord["interactionStateJson"]>,
    text: string
  ): Promise<void> {
    if (!this.deps.personalityRepo) return;
    const fieldKey = state.profileWizardField as OwnerProfileFieldKey | undefined;
    if (!fieldKey || !OWNER_PROFILE_FIELDS.some((f) => f.key === fieldKey)) {
      return;
    }

    const checked = validateOwnerProfileFieldInput(fieldKey, text);
    if (!checked.ok) {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_WIZ_ERR`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: checked.error,
            replyMarkup: {
              inline_keyboard: [
                [
                  { text: "Skip Question", callback_data: "profile:wizard:skip_step" },
                  { text: "Cancel", callback_data: "profile:wizard:cancel" }
                ]
              ]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    const existing = await this.deps.personalityRepo.getActiveProfile(owner.id);
    const profile = extractOwnerIdentityProfile(existing);
    (profile as Record<string, unknown>)[fieldKey] = checked.value;
    const payload = buildOwnerProfilePersistencePayload(profile);

    await this.deps.personalityRepo.saveOwnerProfileAtomically({
      ownerId: owner.id,
      ...payload,
      auditAction: "OWNER_PROFILE_UPDATED"
    });

    await this.advanceProfileWizard(
      updateId,
      owner,
      chatId,
      profile,
      state.profileWizardSkipped ?? []
    );
  }

  private async handleProfileEditFieldText(
    updateId: number,
    owner: OwnerRecord,
    chatId: number,
    state: NonNullable<OwnerRecord["interactionStateJson"]>,
    text: string
  ): Promise<void> {
    if (!this.deps.personalityRepo) return;
    const fieldKey = state.profileEditField as OwnerProfileFieldKey | undefined;
    if (!fieldKey || !OWNER_PROFILE_FIELDS.some((f) => f.key === fieldKey)) {
      return;
    }

    const checked = validateOwnerProfileFieldInput(fieldKey, text);
    if (!checked.ok) {
      const res = await this.deps.ownerRepo.updateSettingsAtomically({
        updateId,
        ownerId: owner.id,
        patch: {},
        notification: {
          chatId,
          idempotencyKey: `cfg:${updateId}:PROFILE_EDIT_ERR`,
          kind: "SEND_MESSAGE",
          payloadJson: {
            text: checked.error,
            replyMarkup: {
              inline_keyboard: [[{ text: "Cancel", callback_data: "profile:view" }]]
            }
          }
        }
      });
      if (!res.deduplicated) this.scheduleNotification(res.notificationId);
      return;
    }

    const meta = getOwnerProfileFieldMeta(fieldKey);
    const existing = await this.deps.personalityRepo.getActiveProfile(owner.id);
    const profile = extractOwnerIdentityProfile(existing);
    (profile as Record<string, unknown>)[fieldKey] = checked.value;
    const payload = buildOwnerProfilePersistencePayload(profile);

    await this.deps.personalityRepo.saveOwnerProfileAtomically({
      ownerId: owner.id,
      ...payload,
      auditAction: "OWNER_PROFILE_UPDATED"
    });

    const res = await this.deps.ownerRepo.updateSettingsAtomically({
      updateId,
      ownerId: owner.id,
      patch: { interactionStateJson: clearTransientInteractionState(owner) },
      notification: {
        chatId,
        idempotencyKey: `cfg:${updateId}:PROFILE_EDIT_OK`,
        kind: "SEND_MESSAGE",
        payloadJson: {
          parseMode: "HTML",
          text: `✓ Updated <b>${escapeHtml(meta.label)}</b>.`,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "Back to Section", callback_data: `profile:section:${meta.section}` },
                { text: "My Profile", callback_data: "profile:view" }
              ]
            ]
          }
        }
      }
    });
    if (!res.deduplicated) this.scheduleNotification(res.notificationId);
  }
}

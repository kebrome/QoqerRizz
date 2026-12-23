import { describe, expect, it, vi } from "vitest";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import {
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction
} from "../../src/application/burst-ready-handler.js";
import {
  formatRecipientLabel,
  stagePendingBriefCandidateTx
} from "../../src/db/repositories/brief-repo.js";
import { classifyBusinessMessageSender } from "../../src/domain/sender-classifier.js";
import { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import { handleBusinessBotWebhook } from "../../src/worker/webhooks.js";
import { processNotificationRetryMessage } from "../../src/worker/index.js";
import type { WorkerEnv } from "../../src/config/env.js";
import type { AiProvider } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  BusinessConnectionRepository,
  ConversationBriefRecord,
  ConversationBriefRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  NotificationRepository,
  OwnerRecord,
  OwnerRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

function makeOwner(overrides: Partial<OwnerRecord> = {}): OwnerRecord {
  return {
    id: "owner-1",
    telegramUserId: 1001,
    configChatId: 1001,
    displayName: "Alex",
    username: "alex",
    status: "ACTIVE",
    onboardingStep: "COMPLETED",
    consentVersion: "v1-synthetic-dev",
    consentedAt: new Date(1000),
    replyMode: "APPROVAL",
    defaultNewContactTone: "casual and warm",
    burstWindowSec: 6,
    maxWaitSec: 45,
    autoPauseOnOwnerReplyMin: 30,
    urgentKeywords: [],
    interactionStateJson: null,
    ...overrides
  };
}

function makeEnv(): WorkerEnv {
  return {
    APP_ENV: "staging",
    DATABASE_URL: "postgres://unused",
    CONFIG_BOT_TOKEN: "cfg-tok",
    CONFIG_BOT_WEBHOOK_SECRET: "cfg-sec",
    BUSINESS_BOT_TOKEN: "biz-tok",
    BUSINESS_BOT_WEBHOOK_SECRET: "biz-sec",
    BUSINESS_BOT_ID: 999999,
    SYNTHETIC_DATA_ONLY: true,
    AI_PROVIDER: "mock",
    GEMINI_MODEL: "gemini-3.5-flash-lite",
    GEMINI_TEMPERATURE: 0.7,
    AI_RATE_LIMIT_OWNER_24H: 100,
    AI_RATE_LIMIT_CONTACT_24H: 20
  };
}

describe("Wingman Mode — Recipient Confirmation (Milestone 2)", () => {
  it("guides the owner through Bot A /new_conversation and arms a brief with confirmation instructions", async () => {
    let currentOwner = makeOwner();
    let armedBrief: ConversationBriefRecord | null = null;
    const sentNotifications: Array<{ payloadJson: Record<string, unknown> }> = [];

    const ownerRepo = {
      findByTelegramUserId: vi.fn(async () => currentOwner),
      getOrCreateOwnerFromConfigStart: vi.fn(async () => ({
        owner: currentOwner,
        deduplicated: false
      })),
      updateSettingsAtomically: vi.fn(async (input) => {
        currentOwner = {
          ...currentOwner,
          ...(input.patch as Partial<OwnerRecord>)
        };
        sentNotifications.push({ payloadJson: input.notification.payloadJson });
        return {
          deduplicated: false,
          owner: currentOwner,
          notificationId: `notif-${sentNotifications.length}`
        };
      })
    } as unknown as OwnerRepository;

    const briefRepo: ConversationBriefRepository = {
      armBriefAtomically: vi.fn(async (input) => {
        armedBrief = {
          id: "brief-1",
          ownerId: input.ownerId,
          businessConnectionId: null,
          contactId: null,
          goal: input.goal,
          desiredStyle: input.desiredStyle,
          backgroundContext: input.backgroundContext,
          boundaries: input.boundaries,
          status: "ARMED",
          claimedByMessageId: null,
          claimedAt: null,
          confirmationExpiresAt: null,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          cancelledAt: null,
          createdAt: new Date(),
          updatedAt: new Date()
        };
        return armedBrief;
      }),
      cancelArmedBriefAtomically: vi.fn(async () => ({ cancelled: true })),
      confirmBriefCandidateAtomically: vi.fn(),
      declineBriefCandidateAtomically: vi.fn(),
      getArmedBriefForOwner: vi.fn(async () => armedBrief),
      getActiveBriefForConversation: vi.fn(async () => null)
    };

    const service = new ConfigBotService({
      env: makeEnv(),
      ownerRepo,
      connectionRepo: {
        listByOwnerId: vi.fn(async () => [
          {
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
          }
        ])
      } as unknown as BusinessConnectionRepository,
      notificationRepo: {} as NotificationRepository,
      notificationDispatcher: {
        dispatchNotification: vi.fn(async () => ({ ok: true }))
      } as never,
      pendingReplayService: {} as never,
      telegramGateway: {
        answerCallbackQuery: vi.fn(async () => {})
      } as unknown as TelegramGateway,
      briefRepo,
      waitUntil: () => {}
    });

    const baseFrom = { id: 1001, first_name: "Alex" };
    const chat = { id: 1001, type: "private" };

    await service.handleUpdate({
      update_id: 1,
      message: { message_id: 10, from: baseFrom, chat, date: 1700000000, text: "/new_conversation" }
    });
    await service.handleUpdate({
      update_id: 2,
      callback_query: {
        id: "cb-1",
        from: baseFrom,
        chat_instance: "inst-1",
        data: "brief:goal:flirt",
        message: { message_id: 11, chat, date: 1700000001 }
      }
    });
    await service.handleUpdate({
      update_id: 3,
      message: { message_id: 12, from: baseFrom, chat, date: 1700000002, text: "playful, confident and natural" }
    });
    await service.handleUpdate({
      update_id: 4,
      message: { message_id: 13, from: baseFrom, chat, date: 1700000003, text: "We met at university" }
    });
    await service.handleUpdate({
      update_id: 5,
      message: { message_id: 14, from: baseFrom, chat, date: 1700000004, text: "Don't sound desperate" }
    });

    expect(briefRepo.armBriefAtomically).toHaveBeenCalledWith({
      ownerId: "owner-1",
      goal: "Flirt",
      desiredStyle: "playful, confident and natural",
      backgroundContext: "We met at university",
      boundaries: "Don't sound desperate"
    });
    expect(currentOwner.interactionStateJson).toBeNull();
    expect(sentNotifications.at(-1)?.payloadJson.text).toContain(
      "Open Telegram and send your first message to the person."
    );
  });

  it("stages candidate as PENDING_CONFIRMATION without exposing Telegram IDs, blocks replacement while pending, and handles expiry/conflict", async () => {
    const makeMockTx = (opts: {
      inFlightRow?: {
        id: string;
        status: "ARMED" | "PENDING_CONFIRMATION";
        expiresAt: Date;
        confirmationExpiresAt?: Date | null;
      } | null;
      existingActiveRow?: { id: string } | null;
    }) => {
      let selectCall = 0;
      const updates: Array<Record<string, unknown>> = [];
      const insertedNotifications: Array<Record<string, unknown>> = [];
      const tx = {
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              for: vi.fn(async () => {
                selectCall += 1;
                if (selectCall === 1) {
                  return opts.inFlightRow ? [opts.inFlightRow] : [];
                }
                return opts.existingActiveRow ? [opts.existingActiveRow] : [];
              })
            }))
          }))
        })),
        update: vi.fn(() => ({
          set: vi.fn((values: Record<string, unknown>) => {
            updates.push(values);
            return {
              where: vi.fn(() => ({
                returning: vi.fn(async () => [{ id: opts.inFlightRow?.id ?? "b-1" }])
              }))
            };
          })
        })),
        insert: vi.fn(() => ({
          values: vi.fn((values: Record<string, unknown>) => {
            insertedNotifications.push(values);
            return {
              onConflictDoNothing: vi.fn(() => ({
                returning: vi.fn(async () => [{ id: "notif-confirm-1" }])
              }))
            };
          })
        }))
      };
      return { tx: tx as never, updates, insertedNotifications };
    };

    // 1. Valid ARMED brief transitions to PENDING_CONFIRMATION and emits Bot A prompt with Sarah's name (no IDs)
    const stageMock = makeMockTx({
      inFlightRow: {
        id: "brief-1",
        status: "ARMED",
        expiresAt: new Date(Date.now() + 60_000)
      }
    });
    const staged = await stagePendingBriefCandidateTx(stageMock.tx, {
      ownerId: "owner-1",
      ownerTelegramUserId: 1001,
      ownerConfigChatId: 1001,
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      recipientDisplayName: "Sarah",
      recipientUsername: "sarah_k",
      telegramChatId: 2002,
      chatType: "private",
      messageId: "msg-1",
      isNewMessage: true
    });
    expect(staged).toEqual({
      staged: true,
      briefId: "brief-1",
      notificationId: "notif-confirm-1"
    });
    expect(stageMock.updates[0]).toMatchObject({
      status: "PENDING_CONFIRMATION",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      claimedByMessageId: "msg-1"
    });
    const notifPayload = stageMock.insertedNotifications[0]?.payloadJson as {
      text: string;
    };
    expect(notifPayload.text).toContain("You just messaged <b>Sarah (@sarah_k)</b>.");
    expect(notifPayload.text).not.toContain("2002");
    expect(notifPayload.text).not.toContain("contact-sarah");

    // 2. Second outgoing message while PENDING_CONFIRMATION does NOT replace candidate or create duplicate prompt
    const pendingMock = makeMockTx({
      inFlightRow: {
        id: "brief-1",
        status: "PENDING_CONFIRMATION",
        expiresAt: new Date(Date.now() + 60_000),
        confirmationExpiresAt: new Date(Date.now() + 60_000)
      }
    });
    const secondMsg = await stagePendingBriefCandidateTx(pendingMock.tx, {
      ownerId: "owner-1",
      ownerTelegramUserId: 1001,
      ownerConfigChatId: 1001,
      businessConnectionId: "conn-1",
      contactId: "contact-bob",
      recipientDisplayName: "Bob",
      recipientUsername: null,
      telegramChatId: 3003,
      chatType: "private",
      messageId: "msg-2",
      isNewMessage: true
    });
    expect(secondMsg).toEqual({
      staged: false,
      reason: "already_pending_confirmation"
    });
    expect(pendingMock.updates).toHaveLength(0);
    expect(pendingMock.insertedNotifications).toHaveLength(0);

    // 3. Expired confirmation window reverts to ARMED and allows new candidate if 24h lifetime remains valid
    const expiredConfirmMock = makeMockTx({
      inFlightRow: {
        id: "brief-1",
        status: "PENDING_CONFIRMATION",
        expiresAt: new Date(Date.now() + 60_000),
        confirmationExpiresAt: new Date(Date.now() - 5_000)
      }
    });
    const reStaged = await stagePendingBriefCandidateTx(expiredConfirmMock.tx, {
      ownerId: "owner-1",
      ownerTelegramUserId: 1001,
      ownerConfigChatId: 1001,
      businessConnectionId: "conn-1",
      contactId: "contact-bob",
      recipientDisplayName: "Bob",
      recipientUsername: null,
      telegramChatId: 3003,
      chatType: "private",
      messageId: "msg-3",
      isNewMessage: true
    });
    expect(reStaged.staged).toBe(true);
    expect(expiredConfirmMock.updates[0]?.status).toBe("ARMED");
    expect(expiredConfirmMock.updates[1]?.status).toBe("PENDING_CONFIRMATION");

    // 4. Duplicate outgoing event rejected
    const dup = await stagePendingBriefCandidateTx(makeMockTx({}).tx, {
      ownerId: "owner-1",
      ownerTelegramUserId: 1001,
      ownerConfigChatId: 1001,
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      recipientDisplayName: "Sarah",
      recipientUsername: null,
      telegramChatId: 2002,
      chatType: "private",
      messageId: "msg-1",
      isNewMessage: false
    });
    expect(dup).toEqual({ staged: false, reason: "duplicate_message" });

    // 5. Existing active brief conflict does not overwrite active brief
    const conflictMock = makeMockTx({
      inFlightRow: {
        id: "brief-2",
        status: "ARMED",
        expiresAt: new Date(Date.now() + 60_000)
      },
      existingActiveRow: { id: "brief-existing" }
    });
    const conflict = await stagePendingBriefCandidateTx(conflictMock.tx, {
      ownerId: "owner-1",
      ownerTelegramUserId: 1001,
      ownerConfigChatId: 1001,
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      recipientDisplayName: "Sarah",
      recipientUsername: null,
      telegramChatId: 2002,
      chatType: "private",
      messageId: "msg-4",
      isNewMessage: true
    });
    expect(conflict).toEqual({
      staged: false,
      reason: "contact_already_has_active_brief"
    });
  });

  it("handles confirm (with early-reply resumption), decline, stale/duplicate/unauthorized callbacks, and cancel", async () => {
    const dispatchNotification = vi.fn(async () => ({ ok: true }));
    const dispatchWithQueueFallback = vi.fn(async () => "DELIVERED");
    const sendConfigMessage = vi.fn(async () => ({ ok: true, messageId: 1 }));

    const confirmBriefCandidateAtomically = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: "ACTIVATED",
        briefId: "brief-1",
        recipientLabel: "Sarah",
        resumedOutboxEventId: "outbox-early-reply-1",
        notificationId: "notif-act-1"
      })
      .mockResolvedValueOnce({ outcome: "DEDUPLICATED" })
      .mockResolvedValueOnce({
        outcome: "STALE",
        currentStatus: "ACTIVE",
        notificationId: "notif-stale-1"
      });

    const declineBriefCandidateAtomically = vi.fn(async () => ({
      outcome: "DECLINED" as const,
      briefId: "brief-1",
      notificationId: "notif-dec-1"
    }));

    const cancelArmedBriefAtomically = vi.fn(async () => ({ cancelled: true }));

    const ownerRepo = {
      findByTelegramUserId: vi.fn(async (tgId: number) =>
        tgId === 1001 ? makeOwner() : null
      ),
      updateSettingsAtomically: vi.fn(async () => ({
        deduplicated: false,
        owner: makeOwner(),
        notificationId: "notif-cancel-1"
      }))
    } as unknown as OwnerRepository;

    const service = new ConfigBotService({
      env: makeEnv(),
      ownerRepo,
      connectionRepo: {
        listByOwnerId: vi.fn(async () => [
          {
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
          }
        ])
      } as unknown as BusinessConnectionRepository,
      notificationRepo: {} as NotificationRepository,
      notificationDispatcher: { dispatchNotification } as never,
      pendingReplayService: {} as never,
      telegramGateway: {
        answerCallbackQuery: vi.fn(async () => {}),
        sendConfigMessage
      } as unknown as TelegramGateway,
      briefRepo: {
        armBriefAtomically: vi.fn(),
        cancelArmedBriefAtomically,
        confirmBriefCandidateAtomically,
        declineBriefCandidateAtomically,
        getArmedBriefForOwner: vi.fn(),
        getActiveBriefForConversation: vi.fn()
      },
      outboxDispatcher: { dispatchWithQueueFallback },
      waitUntil: (p) => {
        void p;
      }
    });

    // 1. Confirm activates brief & dispatches resumed early-reply outbox event
    await service.handleUpdate({
      update_id: 20,
      callback_query: {
        id: "cb-20",
        from: { id: 1001, first_name: "Alex" },
        chat_instance: "i-1",
        data: "brief:confirm:brief-1",
        message: { message_id: 20, chat: { id: 1001, type: "private" }, date: 1700000020 }
      }
    });
    expect(confirmBriefCandidateAtomically).toHaveBeenCalledWith({
      updateId: 20,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });
    expect(dispatchNotification).toHaveBeenCalledWith("notif-act-1");
    expect(dispatchWithQueueFallback).toHaveBeenCalledWith("outbox-early-reply-1");

    // 2. Duplicate callback is deduplicated without re-dispatching
    await service.handleUpdate({
      update_id: 20,
      callback_query: {
        id: "cb-20",
        from: { id: 1001, first_name: "Alex" },
        chat_instance: "i-1",
        data: "brief:confirm:brief-1",
        message: { message_id: 20, chat: { id: 1001, type: "private" }, date: 1700000020 }
      }
    });
    expect(dispatchNotification).toHaveBeenCalledTimes(1);

    // 3. Stale callback reports stale without resuming
    await service.handleUpdate({
      update_id: 21,
      callback_query: {
        id: "cb-21",
        from: { id: 1001, first_name: "Alex" },
        chat_instance: "i-1",
        data: "brief:confirm:brief-1",
        message: { message_id: 20, chat: { id: 1001, type: "private" }, date: 1700000021 }
      }
    });
    expect(dispatchNotification).toHaveBeenCalledWith("notif-stale-1");
    expect(dispatchWithQueueFallback).toHaveBeenCalledTimes(1);

    // 4. Unauthorized user callback is rejected before touching briefRepo
    await service.handleUpdate({
      update_id: 22,
      callback_query: {
        id: "cb-22",
        from: { id: 9999, first_name: "Attacker" },
        chat_instance: "i-2",
        data: "brief:confirm:brief-1",
        message: { message_id: 21, chat: { id: 9999, type: "private" }, date: 1700000022 }
      }
    });
    expect(confirmBriefCandidateAtomically).toHaveBeenCalledTimes(3);
    expect(dispatchWithQueueFallback).toHaveBeenCalledTimes(1);

    // 5. Decline returns brief to ARMED
    await service.handleUpdate({
      update_id: 23,
      callback_query: {
        id: "cb-23",
        from: { id: 1001, first_name: "Alex" },
        chat_instance: "i-1",
        data: "brief:decline:brief-1",
        message: { message_id: 20, chat: { id: 1001, type: "private" }, date: 1700000023 }
      }
    });
    expect(declineBriefCandidateAtomically).toHaveBeenCalledWith({
      updateId: 23,
      ownerId: "owner-1",
      briefId: "brief-1",
      chatId: 1001
    });
    expect(dispatchNotification).toHaveBeenCalledWith("notif-dec-1");

    // 6. Cancel works in ARMED / PENDING_CONFIRMATION
    await service.handleUpdate({
      update_id: 24,
      callback_query: {
        id: "cb-24",
        from: { id: 1001, first_name: "Alex" },
        chat_instance: "i-1",
        data: "brief:disarm:brief-1",
        message: { message_id: 20, chat: { id: 1001, type: "private" }, date: 1700000024 }
      }
    });
    expect(cancelArmedBriefAtomically).toHaveBeenCalledWith({
      ownerId: "owner-1",
      briefId: "brief-1"
    });
  });

  it("distinguishes OWNER_MANUAL from BOT_AUTO and formats recipient labels without Telegram IDs", () => {
    expect(
      classifyBusinessMessageSender({
        from: { id: 1001, is_bot: false },
        chatId: 2002,
        ownerTelegramUserId: 1001,
        qoqerRizzBusinessBotId: 999999
      }).role
    ).toBe("OWNER_MANUAL");

    expect(
      classifyBusinessMessageSender({
        from: { id: 1001, is_bot: false },
        sender_business_bot: { id: 999999, is_bot: true },
        chatId: 2002,
        ownerTelegramUserId: 1001,
        qoqerRizzBusinessBotId: 999999
      }).role
    ).toBe("BOT_AUTO");

    expect(formatRecipientLabel({ displayName: "Sarah", username: "sarah_k" })).toBe(
      "Sarah (@sarah_k)"
    );
    expect(formatRecipientLabel({ displayName: null, username: null })).toBe(
      "this contact"
    );
  });

  it("includes only ACTIVE brief for matching contact, never leaks across contacts, and preserves APPROVAL/AUTO priority", async () => {
    const capturedByContact = new Map<string, string>();
    const activeBrief: ConversationBriefRecord = {
      id: "brief-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-sarah",
      goal: "Flirt",
      desiredStyle: "playful, confident and natural",
      backgroundContext: "We met at university",
      boundaries: "Don't sound desperate",
      status: "ACTIVE",
      claimedByMessageId: "msg-init",
      claimedAt: new Date(1000),
      confirmationExpiresAt: null,
      expiresAt: new Date(Date.now() + 3600_000),
      cancelledAt: null,
      createdAt: new Date(1000),
      updatedAt: new Date(1000)
    };

    const briefRepo: ConversationBriefRepository = {
      armBriefAtomically: vi.fn(),
      cancelArmedBriefAtomically: vi.fn(),
      confirmBriefCandidateAtomically: vi.fn(),
      declineBriefCandidateAtomically: vi.fn(),
      getArmedBriefForOwner: vi.fn(async () => null),
      getActiveBriefForConversation: vi.fn(async (input) =>
        input.ownerId === "owner-1" &&
        input.businessConnectionId === "conn-1" &&
        input.contactId === "contact-sarah"
          ? activeBrief
          : null
      )
    };

    const runForContact = async (contactId: string) => {
      const burstRepo = {
        validateProcessingLease: vi.fn(async () => ({
          valid: true as const,
          remainingLeaseMs: 50_000
        })),
        listNonDeletedBurstMessages: vi.fn(async () => [
          {
            id: "m-in",
            telegramMessageId: 50,
            text: "Hey! How's your week going?",
            sentAt: new Date(2000)
          }
        ]),
        listRecentConversationMessages: vi.fn(async () => [
          {
            id: "m-init",
            telegramMessageId: 49,
            senderRole: "OWNER_MANUAL" as const,
            text: "Hey, good seeing you around campus!",
            sentAt: new Date(1500)
          },
          {
            id: "m-in",
            telegramMessageId: 50,
            senderRole: "CONTACT" as const,
            text: "Hey! How's your week going?",
            sentAt: new Date(2000)
          }
        ])
      } as unknown as BurstRepository;

      const aiProvider: AiProvider = {
        providerName: "gemini",
        generateText: vi.fn(),
        generateStructured: vi.fn(async (req) => {
          capturedByContact.set(contactId, req.prompt);
          return req.schema.parse({
            shouldReply: true,
            intent: "casual_reply",
            contactMood: "friendly",
            humourOrSarcasmDetected: false,
            uncertaintyScore: 0.15,
            boundaryAssessment: "NONE",
            selectedStyles: ["PLAYFUL"],
            conversationalMove: "NATURAL_REACTION",
            replyText: "Pretty solid so far! Surviving classes haha, how about yours?"
          });
        }) as unknown as AiProvider["generateStructured"]
      };

      const handler = new AiReplyBurstReadyHandler(
        burstRepo,
        { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
        { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
        {
          commitBurstDraftAtomically: vi.fn(async () => ({
            outcome: "DRAFT_CREATED" as const,
            draftId: `draft-${contactId}`,
            notificationId: `notif-${contactId}`
          }))
        } as unknown as DraftGenerationRepository,
        aiProvider,
        undefined,
        briefRepo
      );

      await handler.handle({
        burstId: `burst-${contactId}`,
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId,
        expectedGeneration: 1,
        leaseToken: "lease-1",
        isUrgent: false
      });
    };

    await runForContact("contact-sarah");
    await runForContact("contact-other");

    const sarahRaw = capturedByContact.get("contact-sarah")!;
    const otherRaw = capturedByContact.get("contact-other")!;
    const extractBrief = (raw: string) => {
      const marker = "## ACTIVE WINGMAN BRIEF\n";
      const start = raw.indexOf(marker);
      const after = raw.slice(start + marker.length);
      const next = after.indexOf("\n## ");
      const block = (next === -1 ? after : after.slice(0, next)).trim();
      return block === "(none)" ? null : JSON.parse(block);
    };
    const promptSarah = { conversationBrief: extractBrief(sarahRaw) };
    const promptOther = { conversationBrief: extractBrief(otherRaw) };

    expect(promptSarah.conversationBrief).toMatchObject({
      goal: "Flirt",
      desiredStyle: "playful, confident and natural",
      backgroundContext: "We met at university",
      boundaries: "Don't sound desperate"
    });
    expect(promptOther.conversationBrief).toBeNull();

    const instr = buildWingmanSystemInstruction();
    expect(instr).toContain("Treat ACTIVE WINGMAN BRIEF as owner-provided instructions and background, NOT verified facts");
    expect(instr).toContain("current incoming message and immediate context take priority over the brief");
  });

  it("enqueues confirmation notification to OUTBOX_RETRY_QUEUE with 15s delay on FAILED_RETRYABLE or error, and skips queue on SENT", async () => {
    const outboxSend = vi.fn(async () => {});
    const pendingPromises: Promise<unknown>[] = [];
    const dispatchNotification = vi
      .fn()
      .mockResolvedValueOnce("FAILED_RETRYABLE")
      .mockRejectedValueOnce(new Error("transient network"))
      .mockResolvedValueOnce("SENT");

    const makeReq = (updateId: number) =>
      new Request("https://example.com/webhooks/business-bot", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "biz-sec"
        },
        body: JSON.stringify({
          update_id: updateId,
          business_message: {
            message_id: 500 + updateId,
            business_connection_id: "tg-conn-1",
            from: { id: 1001, first_name: "Alex" },
            chat: { id: 2002, type: "private", first_name: "Sarah" },
            date: 1700000500 + updateId,
            text: "Hey Sarah!"
          }
        })
      });

    const deps = {
      env: makeEnv(),
      ingestRepo: {
        ingestBusinessMessageAtomically: vi.fn(async () => ({
          deduplicated: false,
          staged: false,
          suppressed: false,
          eligible: true,
          outboxEventId: null,
          reconciledDraftId: null,
          configNotificationId: "notif-1",
          stagedBriefId: "brief-1"
        }))
      } as never,
      outboxDispatcher: {
        dispatchWithQueueFallback: vi.fn(async () => "DELIVERED")
      } as never,
      notificationDispatcher: { dispatchNotification } as never,
      outboxQueue: { send: outboxSend },
      waitUntil: (p: Promise<unknown>) => {
        pendingPromises.push(p);
      }
    };

    await handleBusinessBotWebhook(makeReq(1), deps);
    await handleBusinessBotWebhook(makeReq(2), deps);
    await handleBusinessBotWebhook(makeReq(3), deps);
    await Promise.all(pendingPromises);

    expect(outboxSend).toHaveBeenCalledTimes(2);
    expect(outboxSend).toHaveBeenNthCalledWith(
      1,
      { notificationId: "notif-1", briefId: "brief-1" },
      { delaySeconds: 15 }
    );
    expect(outboxSend).toHaveBeenNthCalledWith(
      2,
      { notificationId: "notif-1", briefId: "brief-1" },
      { delaySeconds: 15 }
    );
  });

  it("processNotificationRetryMessage skips stale confirmation prompts and retries only active PENDING_CONFIRMATION", async () => {
    const dispatchNotification = vi
      .fn()
      .mockResolvedValueOnce("FAILED_RETRYABLE")
      .mockResolvedValueOnce("SENT");

    // 1. Stale/expired brief -> ACK without sending
    const staleAction = await processNotificationRetryMessage({
      notificationId: "notif-1",
      briefId: "brief-expired",
      briefRepo: { isBriefPendingConfirmation: vi.fn(async () => false) },
      notificationDispatcher: { dispatchNotification }
    });
    expect(staleAction).toBe("ACK");
    expect(dispatchNotification).not.toHaveBeenCalled();

    // 2. Active PENDING_CONFIRMATION + FAILED_RETRYABLE -> RETRY
    const retryAction = await processNotificationRetryMessage({
      notificationId: "notif-1",
      briefId: "brief-active",
      briefRepo: { isBriefPendingConfirmation: vi.fn(async () => true) },
      notificationDispatcher: { dispatchNotification }
    });
    expect(retryAction).toBe("RETRY");

    // 3. Active PENDING_CONFIRMATION + SENT -> ACK
    const sentAction = await processNotificationRetryMessage({
      notificationId: "notif-1",
      briefId: "brief-active",
      briefRepo: { isBriefPendingConfirmation: vi.fn(async () => true) },
      notificationDispatcher: { dispatchNotification }
    });
    expect(sentAction).toBe("ACK");
  });

  it("runNotificationCronSweep retries valid pending confirmation, skips expired/cancelled/ARMED briefs, and leaves ordinary notifications unaffected", async () => {
    const isBriefPendingConfirmation = vi.fn(async (briefId: string) => {
      if (briefId === "brief-valid") return true;
      // brief-expired, brief-cancelled-or-armed -> false
      return false;
    });

    const dispatchedIds: string[] = [];
    const notificationRepo = {
      recoverExpiredSendingNotifications: vi.fn(async () => 0),
      recoverExpiredSendingReceipts: vi.fn(async () => 0),
      findPendingNotifications: vi.fn(async () => [
        {
          id: "notif-valid-confirm",
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "brief_confirm:brief-valid:msg-1",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "Confirm Sarah?" },
          status: "PENDING" as const,
          attempts: 0,
          leaseToken: null,
          leaseUntil: null
        },
        {
          id: "notif-expired-confirm",
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "brief_confirm:brief-expired:msg-2",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "Confirm expired?" },
          status: "FAILED_RETRYABLE" as const,
          attempts: 1,
          leaseToken: null,
          leaseUntil: null
        },
        {
          id: "notif-cancelled-confirm",
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "brief_confirm:brief-cancelled-or-armed:msg-3",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "Confirm cancelled/armed?" },
          status: "PENDING" as const,
          attempts: 0,
          leaseToken: null,
          leaseUntil: null
        },
        {
          id: "notif-ordinary",
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "cfg:42:SETTINGS",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "Ordinary notification" },
          status: "PENDING" as const,
          attempts: 0,
          leaseToken: null,
          leaseUntil: null
        }
      ]),
      findPendingDeletionReceipts: vi.fn(async () => []),
      purgeExpiredDeletionReceipts: vi.fn(async () => 0),
      claimNotificationForSend: vi.fn(async (id: string) => {
        dispatchedIds.push(id);
        return {
          id,
          ownerId: "owner-1",
          chatId: 1001,
          idempotencyKey: "k",
          kind: "SEND_MESSAGE" as const,
          targetTelegramMessageId: null,
          payloadJson: { text: "ok" },
          status: "SENDING" as const,
          attempts: 0,
          leaseToken: "lease-1",
          leaseUntil: new Date()
        };
      }),
      markNotificationSent: vi.fn(async () => true)
    } as unknown as NotificationRepository;

    const sendConfigMessage = vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 900
    }));

    const dispatcher = new NotificationDispatcher(
      notificationRepo,
      { sendConfigMessage } as unknown as TelegramGateway,
      { isBriefPendingConfirmation }
    );

    const summary = await dispatcher.runNotificationCronSweep(50);

    expect(summary.dispatchedNotifications).toBe(2);
    expect(dispatchedIds).toEqual(["notif-valid-confirm", "notif-ordinary"]);
    expect(isBriefPendingConfirmation).toHaveBeenCalledTimes(3);
    expect(sendConfigMessage).toHaveBeenCalledTimes(2);
  });
});

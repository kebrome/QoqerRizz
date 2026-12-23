import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction
} from "../../src/application/burst-ready-handler.js";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import {
  buildCompactOwnerProfileForAi,
  buildOwnerProfilePersistencePayload,
  extractOwnerIdentityProfile,
  validateOwnerProfileFieldInput
} from "../../src/domain/owner-profile.js";
import type { AiProvider } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  ConversationBriefRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  OwnerPersonalityProfileRecord,
  OwnerRecord,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeOwner(id: string, tgId: number): OwnerRecord {
  return {
    id,
    telegramUserId: tgId,
    username: `user_${tgId}`,
    displayName: `User ${tgId}`,
    configChatId: tgId,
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
}

function makeBotHarness(initialOwners: OwnerRecord[]) {
  const ownersMap = new Map(initialOwners.map((o) => [o.id, { ...o }]));
  const profilesMap = new Map<string, OwnerPersonalityProfileRecord>();
  const sentNotifications: Array<{ id: string; payload: Record<string, unknown> }> = [];
  const directMessages: Array<{ chatId: number; text: string; replyMarkup?: unknown }> = [];
  let notifSeq = 0;

  const ownerRepo = {
    findByTelegramUserId: vi.fn(async (tgId: number) => {
      for (const o of ownersMap.values()) {
        if (o.telegramUserId === tgId) return { ...o };
      }
      return null;
    }),
    updateSettingsAtomically: vi.fn(async (input) => {
      const o = ownersMap.get(input.ownerId);
      if (!o) throw new Error("Owner not found");
      if (input.patch.interactionStateJson !== undefined) {
        o.interactionStateJson = input.patch.interactionStateJson;
      }
      if (input.patch.defaultNewContactTone !== undefined) {
        o.defaultNewContactTone = input.patch.defaultNewContactTone;
      }
      let notificationId: string | null = null;
      if (input.notification) {
        notificationId = `notif-${++notifSeq}`;
        sentNotifications.push({
          id: notificationId,
          payload: input.notification.payloadJson
        });
      }
      return { deduplicated: false, owner: { ...o }, notificationId };
    }),
    completeOnboardingAndLinkAtomically: vi.fn(async (input) => {
      const o = ownersMap.get(input.ownerId)!;
      o.status = "ACTIVE";
      o.onboardingStep = "COMPLETED";
      o.defaultNewContactTone = input.defaultNewContactTone;
      const notificationId = `notif-${++notifSeq}`;
      sentNotifications.push({
        id: notificationId,
        payload: input.notification.payloadJson
      });
      return {
        deduplicated: false,
        owner: { ...o },
        notificationId,
        linkedConnectionIds: []
      };
    })
  };

  const personalityRepo: PersonalityRepository = {
    getActiveProfile: vi.fn(async (ownerId: string) => profilesMap.get(ownerId) ?? null),
    getProfileVersion: vi.fn(async () => null),
    saveOwnerProfileAtomically: vi.fn(async (input) => {
      const prev = profilesMap.get(input.ownerId);
      const record: OwnerPersonalityProfileRecord = {
        id: `prof-${input.ownerId}`,
        ownerId: input.ownerId,
        version: (prev?.version ?? 0) + 1,
        isActive: true,
        toneTraitsJson: input.toneTraitsJson,
        boundariesJson: input.boundariesJson,
        knownFactsJson: input.knownFactsJson,
        styleExamplesJson: input.styleExamplesJson,
        sourceSummary: input.sourceSummary,
        createdAt: new Date()
      };
      profilesMap.set(input.ownerId, record);
      return record;
    })
  };

  const svc = new ConfigBotService({
    env: {
      APP_ENV: "staging",
      SYNTHETIC_DATA_ONLY: true,
      AI_PROVIDER: "gemini",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      GEMINI_TEMPERATURE: 0.7,
      AI_RATE_LIMIT_OWNER_24H: 100,
      AI_RATE_LIMIT_CONTACT_24H: 30,
      DATABASE_URL: "postgres://fake",
      CONFIG_BOT_TOKEN: "cfg-tok",
      CONFIG_BOT_WEBHOOK_SECRET: "cfg-sec",
      BUSINESS_BOT_TOKEN: "biz-tok",
      BUSINESS_BOT_WEBHOOK_SECRET: "biz-sec",
      BUSINESS_BOT_ID: 999
    },
    ownerRepo: ownerRepo as never,
    connectionRepo: { listByOwnerId: vi.fn(async () => []) } as never,
    notificationRepo: {} as never,
    notificationDispatcher: {
      dispatchNotification: vi.fn(async () => "SENT")
    } as never,
    pendingReplayService: {} as never,
    telegramGateway: {
      answerCallbackQuery: vi.fn(async () => ({ ok: true })),
      sendConfigMessage: vi.fn(async (req) => {
        directMessages.push(req);
        return { ok: true, telegramMessageId: 1 };
      })
    } as never,
    personalityRepo,
    waitUntil: () => {}
  });

  const sendCb = async (tgId: number, updateId: number, data: string) =>
    svc.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: `cb-${updateId}`,
        from: { id: tgId, first_name: "User" },
        data,
        message: { message_id: 1, chat: { id: tgId, type: "private" } }
      }
    } as never);

  const sendText = async (tgId: number, updateId: number, text: string) =>
    svc.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1700000000,
        from: { id: tgId, first_name: "User" },
        chat: { id: tgId, type: "private" },
        text
      }
    } as never);

  return {
    svc,
    ownersMap,
    profilesMap,
    sentNotifications,
    directMessages,
    personalityRepo,
    sendCb,
    sendText
  };
}

describe("Phase 1A — Owner Identity Profile", () => {
  it("1–4. Wizard creates profile, skips optional questions, saves partial progress, and supports cancel", async () => {
    const h = makeBotHarness([makeOwner("owner-a", 1001)]);

    await h.sendCb(1001, 1, "profile:wizard:start");
    expect(h.ownersMap.get("owner-a")?.interactionStateJson?.awaiting).toBe("PROFILE_WIZARD");
    expect(h.ownersMap.get("owner-a")?.interactionStateJson?.profileWizardField).toBe("preferredName");

    // Answer preferredName
    await h.sendText(1001, 2, "Alex");
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-a")!)).toEqual({
      preferredName: "Alex"
    });
    expect(h.ownersMap.get("owner-a")?.interactionStateJson?.profileWizardField).toBe("age");

    // Skip age
    await h.sendCb(1001, 3, "profile:wizard:skip_step");
    expect(h.ownersMap.get("owner-a")?.interactionStateJson?.profileWizardField).toBe("gender");

    // Cancel wizard — partial progress ("Alex") stays saved
    await h.sendCb(1001, 4, "profile:wizard:cancel");
    expect(h.ownersMap.get("owner-a")?.interactionStateJson).toBeNull();
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-a")!)).toEqual({
      preferredName: "Alex"
    });

    // Resuming wizard skips preferredName (already answered) and asks age
    await h.sendCb(1001, 5, "profile:wizard:start");
    expect(h.ownersMap.get("owner-a")?.interactionStateJson?.profileWizardField).toBe("age");
  });

  it("5–7. Supports editing individual fields, clearing a field, and clearing entire profile with confirmation", async () => {
    const h = makeBotHarness([makeOwner("owner-a", 1001)]);
    const seeded = buildOwnerProfilePersistencePayload({
      preferredName: "Alex",
      age: 26,
      personalBoundaries: "No cheesy pickup lines"
    });
    await h.personalityRepo.saveOwnerProfileAtomically({
      ownerId: "owner-a",
      ...seeded
    });

    // Edit preferredName
    await h.sendCb(1001, 10, "profile:edit:preferredName");
    await h.sendText(1001, 11, "Jordan");
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-a")!)).toEqual({
      preferredName: "Jordan",
      age: 26,
      personalBoundaries: "No cheesy pickup lines"
    });

    // Clear individual field (age)
    await h.sendCb(1001, 12, "profile:clear_field:age");
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-a")!)).toEqual({
      preferredName: "Jordan",
      personalBoundaries: "No cheesy pickup lines"
    });

    // Clear entire profile requires confirmation
    await h.sendCb(1001, 13, "profile:clear_all:ask");
    expect(h.sentNotifications.at(-1)?.payload.text).toContain("Are you sure");
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-a")!).preferredName).toBe("Jordan");

    await h.sendCb(1001, 14, "profile:clear_all:confirm");
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-a")!)).toEqual({});
    expect(buildCompactOwnerProfileForAi(h.profilesMap.get("owner-a")!)).toBeNull();
  });

  it("8. Owner A cannot access or modify Owner B's profile", async () => {
    const h = makeBotHarness([
      makeOwner("owner-a", 1001),
      makeOwner("owner-b", 2002)
    ]);
    await h.personalityRepo.saveOwnerProfileAtomically({
      ownerId: "owner-b",
      ...buildOwnerProfilePersistencePayload({ preferredName: "SecretB" })
    });

    await h.sendCb(1001, 20, "profile:view");
    expect(String(h.sentNotifications.at(-1)?.payload.text)).not.toContain("SecretB");

    await h.sendCb(1001, 21, "profile:clear_all:confirm");
    expect(extractOwnerIdentityProfile(h.profilesMap.get("owner-b")!).preferredName).toBe("SecretB");
  });

  it("9–11. AI context injects compact OWNER_PROVIDED profile without fabricating missing fields, hides age/gender from identityContext, and preserves Wingman Brief priority", async () => {
    expect(validateOwnerProfileFieldInput("age", "15").ok).toBe(false);
    expect(validateOwnerProfileFieldInput("age", "25")).toEqual({ ok: true, value: 25 });

    const payload = buildOwnerProfilePersistencePayload({
      preferredName: "Alex",
      age: 27,
      gender: "Man",
      communicationStyle: "Warm, concise, playful",
      personalBoundaries: "Never sound needy"
    });
    const record: OwnerPersonalityProfileRecord = {
      id: "prof-1",
      ownerId: "owner-1",
      version: 1,
      isActive: true,
      ...payload,
      createdAt: new Date()
    };

    const compact = buildCompactOwnerProfileForAi(record)!;
    expect(compact.source).toBe("OWNER_PROVIDED");
    expect(compact.preferredName).toBe("Alex");
    expect(compact.boundaries).toEqual(["Never sound needy"]);
    expect(compact.identityContext.join(" ")).not.toContain("27");
    expect(compact.identityContext.join(" ")).not.toContain("Man");
    expect(compact).not.toHaveProperty("privateContextNote");

    let capturedPrompt = "";
    const handler = new AiReplyBurstReadyHandler(
      {
        validateProcessingLease: vi.fn(async () => ({ valid: true, remainingLeaseMs: 25_000 })),
        listNonDeletedBurstMessages: vi.fn(async () => [
          { id: "m1", telegramMessageId: 1, senderRole: "CONTACT", text: "Hey!", sentAt: new Date(1000) }
        ]),
        listRecentConversationMessages: vi.fn(async () => []),
        getConversationParticipantContext: vi.fn(async () => ({
          ownerDefaultTone: "casual and warm",
          contactDisplayName: "Maya",
          contactUsername: null
        }))
      } as unknown as BurstRepository,
      { getActiveProfile: vi.fn(async () => record) } as unknown as PersonalityRepository,
      { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
      {
        commitBurstDraftAtomically: vi.fn(async () => ({
          outcome: "DRAFT_CREATED",
          draftId: "d1",
          notificationId: "n1"
        }))
      } as unknown as DraftGenerationRepository,
      {
        providerName: "mock",
        generateStructured: vi.fn(async (req) => {
          capturedPrompt = req.prompt;
          return req.schema.parse({
            shouldReply: true,
            intent: "greeting",
            contactMood: "warm",
            humourOrSarcasmDetected: false,
            uncertaintyScore: 0.1,
            boundaryAssessment: "NONE",
            selectedStyles: ["PLAYFUL"],
            conversationalMove: "NATURAL_REACTION",
            replyText: "Hey!"
          });
        }),
        generateText: vi.fn(async () => "")
      } as unknown as AiProvider,
      undefined,
      {
        getActiveBriefForConversation: vi.fn(async () => ({
          id: "brief-1",
          ownerId: "owner-1",
          businessConnectionId: "conn-1",
          contactId: "contact-1",
          status: "ACTIVE",
          goal: "Flirt",
          desiredStyle: "Confident and teasing",
          backgroundContext: "Met at coffee shop",
          boundaries: "No cheesy lines",
          claimedByMessageId: "m0",
          confirmationExpiresAt: null,
          expiresAt: new Date(Date.now() + 3_600_000),
          createdAt: new Date(),
          updatedAt: new Date()
        }))
      } as unknown as ConversationBriefRepository
    );

    await handler.handle({
      burstId: "b1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "l1",
      isUrgent: false
    });

    expect(capturedPrompt).toContain('"source":"OWNER_PROVIDED"');
    expect(capturedPrompt).toContain('"preferredName":"Alex"');
    expect(capturedPrompt).toContain('"goal":"Flirt"');
    expect(buildWingmanSystemInstruction()).toContain("OWNER VOICE PERSONALIZATION");
    expect(buildWingmanSystemInstruction()).toContain("Age and gender are omitted for privacy");
  });

  it("12. Existing onboarding completion offers optional profile setup and Settings includes My Profile", async () => {
    const onboardingOwner = makeOwner("owner-new", 3003);
    onboardingOwner.status = "ONBOARDING";
    onboardingOwner.onboardingStep = "TONE_SETUP";
    const h = makeBotHarness([onboardingOwner]);

    await h.sendCb(3003, 30, "tone:preset:casual");
    expect(String(h.sentNotifications[0]?.payload.text)).toContain("Style Saved");
    expect(h.directMessages[0]?.text).toContain("Want Qoqer to understand you better?");

    await h.sendCb(3003, 31, "settings:home");
    const settingsKb = JSON.stringify(h.sentNotifications.at(-1)?.payload.replyMarkup);
    expect(settingsKb).toContain("profile:view");
  });

  it("13. Starting, cancelling, completing, and resuming profile setup preserves incomplete Telegram Business connection walkthrough progress", async () => {
    const owner = makeOwner("owner-walk", 4004);
    owner.interactionStateJson = {
      connectionWalkthroughStep: 4,
      connectionWalkthroughVersion: 2
    };
    const h = makeBotHarness([owner]);

    // 1. Start profile wizard while walkthrough is at step 4
    await h.sendCb(4004, 40, "profile:wizard:start");
    expect(h.ownersMap.get("owner-walk")?.interactionStateJson).toMatchObject({
      awaiting: "PROFILE_WIZARD",
      profileWizardField: "preferredName",
      connectionWalkthroughStep: 4,
      connectionWalkthroughVersion: 2
    });

    // 2. Answer preferredName -> walkthrough step 4 still intact
    await h.sendText(4004, 41, "Alex");
    expect(h.ownersMap.get("owner-walk")?.interactionStateJson).toMatchObject({
      awaiting: "PROFILE_WIZARD",
      profileWizardField: "age",
      connectionWalkthroughStep: 4,
      connectionWalkthroughVersion: 2
    });

    // 3. Cancel profile wizard -> transient wizard state cleared, walkthrough step 4 preserved
    await h.sendCb(4004, 42, "profile:wizard:cancel");
    expect(h.ownersMap.get("owner-walk")?.interactionStateJson).toEqual({
      connectionWalkthroughStep: 4,
      connectionWalkthroughVersion: 2
    });

    // 4. Home shows Resume Setup (4/8)
    await h.sendCb(4004, 43, "nav:home");
    const homeKb = JSON.stringify(h.sentNotifications.at(-1)?.payload.replyMarkup);
    expect(homeKb).toContain("conn:step:4");

    // 5. Resume profile setup after interruption -> skips preferredName, asks age, preserves step 4
    await h.sendCb(4004, 44, "profile:wizard:start");
    expect(h.ownersMap.get("owner-walk")?.interactionStateJson).toMatchObject({
      awaiting: "PROFILE_WIZARD",
      profileWizardField: "age",
      connectionWalkthroughStep: 4,
      connectionWalkthroughVersion: 2
    });

    // 6. Edit a field and finish -> walkthrough step 4 still intact
    await h.sendCb(4004, 45, "profile:edit:preferredName");
    await h.sendText(4004, 46, "Jordan");
    expect(h.ownersMap.get("owner-walk")?.interactionStateJson).toEqual({
      connectionWalkthroughStep: 4,
      connectionWalkthroughVersion: 2
    });
  });

  it("14. Phase 1A.1: Injects distinct owner voice profiles (A-D), enforces 6-level priority, and preserves legacy compatibility", async () => {
    const sys = buildWingmanSystemInstruction();
    expect(sys).toContain("OWNER VOICE PERSONALIZATION");
    expect(sys).toContain("Explicit ownerProfile preferences ALWAYS override generic defaultTone when they conflict");
    expect(sys).toContain("1. Safety, consent, and genuine contact boundaries");
    expect(sys).toContain("3. Verified contact facts (knownFacts), contactLabel (if known), and ACTIVE WINGMAN BRIEF.");
    expect(sys).toContain("4. Explicit owner profile preferences (OWNER STYLE & PREFERENCES.ownerProfile).");
    expect(sys).toContain("reserved owner -> CALM; playful owner -> PLAYFUL/HUMOROUS; confident owner -> CONFIDENT");

    const archetypes = [
      {
        name: "Playful and sarcastic",
        profile: {
          personalityDescription: "Quick-witted, playful, slightly sarcastic",
          communicationStyle: "Short, witty replies",
          humorPreferences: "Dry humor and occasional teasing"
        }
      },
      {
        name: "Calm and understated",
        profile: {
          personalityDescription: "Warm, grounded, understated",
          communicationStyle: "Warm but restrained, no excessive punctuation",
          humorPreferences: "Subtle, never forced"
        }
      },
      {
        name: "Confident and expressive",
        profile: {
          personalityDescription: "Direct, confident, warm",
          communicationStyle: "Direct, no unnecessary hesitation or apologies",
          datingPreferences: "Comfortable showing interest, open to coffee meetups"
        }
      },
      {
        name: "Reserved and concise",
        profile: {
          personalityDescription: "Reserved, low-key, observant",
          communicationStyle: "Very short replies, minimal emojis, no forced questions, no unnecessary elaboration"
        }
      }
    ];

    for (const item of archetypes) {
      const payload = buildOwnerProfilePersistencePayload(item.profile);
      const record: OwnerPersonalityProfileRecord = {
        id: `prof-${item.name}`,
        ownerId: "owner-voice",
        version: 1,
        isActive: true,
        ...payload,
        createdAt: new Date()
      };

      let capturedPrompt = "";
      const handler = new AiReplyBurstReadyHandler(
        {
          validateProcessingLease: vi.fn(async () => ({ valid: true, remainingLeaseMs: 25_000 })),
          listNonDeletedBurstMessages: vi.fn(async () => [
            { id: "m1", telegramMessageId: 1, senderRole: "CONTACT", text: "Hey, how's your week?", sentAt: new Date(1000) }
          ]),
          listRecentConversationMessages: vi.fn(async () => []),
          getConversationParticipantContext: vi.fn(async () => ({
            ownerDefaultTone: "friendly and professional",
            contactDisplayName: "Sam",
            contactUsername: null
          }))
        } as unknown as BurstRepository,
        { getActiveProfile: vi.fn(async () => record) } as unknown as PersonalityRepository,
        { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
        {
          commitBurstDraftAtomically: vi.fn(async () => ({
            outcome: "DRAFT_CREATED",
            draftId: "d1",
            notificationId: "n1"
          }))
        } as unknown as DraftGenerationRepository,
        {
          providerName: "mock",
          generateStructured: vi.fn(async (req) => {
            capturedPrompt = req.prompt;
            return req.schema.parse({
              shouldReply: true,
              intent: "casual_checkin",
              contactMood: "warm",
              humourOrSarcasmDetected: false,
              uncertaintyScore: 0.1,
              boundaryAssessment: "NONE",
              selectedStyles: ["CALM"],
              conversationalMove: "NATURAL_REACTION",
              replyText: "Pretty steady so far."
            });
          }),
          generateText: vi.fn(async () => "")
        } as unknown as AiProvider
      );

      await handler.handle({
        burstId: "b-voice",
        ownerId: "owner-voice",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "l1",
        isUrgent: false
      });

      expect(capturedPrompt).toContain('"source":"OWNER_PROVIDED"');
      expect(capturedPrompt).toContain(item.profile.communicationStyle);
    }

    // Legacy non-v1 profile remains compatible
    const legacyCompact = buildCompactOwnerProfileForAi({
      id: "prof-legacy",
      ownerId: "owner-legacy",
      version: 1,
      isActive: true,
      toneTraitsJson: { vibe: "warm" },
      boundariesJson: ["No slang"],
      knownFactsJson: ["Lives in Seattle"],
      styleExamplesJson: ["Hey!"],
      sourceSummary: null,
      createdAt: new Date()
    });
    expect(legacyCompact).toEqual({
      source: "LEGACY",
      boundaries: ["No slang"],
      identityContext: ["Lives in Seattle"]
    });
  });
});

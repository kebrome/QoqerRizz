import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction,
  WINGMAN_REPLY_GEMINI_SCHEMA
} from "../../src/application/burst-ready-handler.js";
import {
  WINGMAN_CONVERSATIONAL_MOVES,
  WINGMAN_STYLES,
  wingmanReplySchema,
  type AiProvider,
  type WingmanReply
} from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  ConversationBriefRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeStrategyHarness(params: {
  history?: Array<{
    id: string;
    telegramMessageId: number;
    senderRole: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO";
    text: string;
    sentAt: Date;
  }>;
  currentText: string;
  brief?: {
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
  } | null;
  cannedReply: WingmanReply;
}) {
  let capturedSystem = "";
  let capturedPrompt = "";
  const committed: Array<{
    shouldReply: boolean;
    draftText: string | null;
    analysisJson: Record<string, unknown>;
  }> = [];

  const aiProvider: AiProvider = {
    providerName: "mock-strategy",
    generateStructured: vi.fn(async (req) => {
      capturedSystem = req.systemInstruction;
      capturedPrompt = req.prompt;
      return req.schema.parse(params.cannedReply);
    }),
    generateText: vi.fn(async () => "")
  };

  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true,
      remainingLeaseMs: 25_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "msg-curr",
        telegramMessageId: 901,
        senderRole: "CONTACT" as const,
        text: params.currentText,
        sentAt: new Date(10_000)
      }
    ]),
    listRecentConversationMessages: vi.fn(async () => params.history ?? []),
    getConversationParticipantContext: vi.fn(async () => ({
      ownerDefaultTone: "casual and warm",
      contactDisplayName: "Maya",
      contactUsername: null
    }))
  } as unknown as BurstRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(async () => null)
  } as unknown as PersonalityRepository;

  const learningSignalRepo = {
    listRecentPartnerFeedback: vi.fn(async () => [])
  } as unknown as LearningSignalRepository;

  const draftGenerationRepo = {
    commitBurstDraftAtomically: vi.fn(async (input) => {
      committed.push({
        shouldReply: input.shouldReply,
        draftText: input.draftText,
        analysisJson: input.analysisJson
      });
      return input.shouldReply
        ? {
            outcome: "DRAFT_CREATED" as const,
            draftId: "draft-1",
            notificationId: "notif-1"
          }
        : { outcome: "NO_REPLY_NEEDED" as const };
    })
  } as unknown as DraftGenerationRepository;

  const briefRepo = {
    getActiveBriefForConversation: vi.fn(async () =>
      params.brief
        ? {
            id: "brief-1",
            ownerId: "owner-1",
            businessConnectionId: "conn-1",
            contactId: "contact-1",
            status: "ACTIVE",
            goal: params.brief.goal,
            desiredStyle: params.brief.desiredStyle,
            backgroundContext: params.brief.backgroundContext,
            boundaries: params.brief.boundaries,
            claimedByMessageId: "msg-0",
            confirmationExpiresAt: null,
            expiresAt: new Date(Date.now() + 3_600_000),
            createdAt: new Date(0),
            updatedAt: new Date(0)
          }
        : null
    )
  } as unknown as ConversationBriefRepository;

  const handler = new AiReplyBurstReadyHandler(
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider,
    undefined,
    briefRepo
  );

  const run = async () => {
    const result = await handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });
    return { result, capturedSystem, capturedPrompt, committed };
  };

  return { run };
}

describe("Phase 3B — Conversational Strategy Layer", () => {
  it("orders selectedStyles and conversationalMove before replyText in WINGMAN_REPLY_GEMINI_SCHEMA", () => {
    const keys = Object.keys(
      (WINGMAN_REPLY_GEMINI_SCHEMA.properties ?? {}) as Record<string, unknown>
    );
    const stylesIdx = keys.indexOf("selectedStyles");
    const moveIdx = keys.indexOf("conversationalMove");
    const replyIdx = keys.indexOf("replyText");

    expect(stylesIdx).toBeGreaterThan(-1);
    expect(moveIdx).toBeGreaterThan(-1);
    expect(replyIdx).toBeGreaterThan(-1);
    expect(stylesIdx).toBeLessThan(replyIdx);
    expect(moveIdx).toBeLessThan(replyIdx);

    const required = WINGMAN_REPLY_GEMINI_SCHEMA.required as string[];
    expect(required).toContain("selectedStyles");
    expect(required).toContain("conversationalMove");
  });

  it("enforces strategy-reply consistency and controlled style combinations in wingmanReplySchema", () => {
    // Valid multi-style combination without trailing question
    const combined = wingmanReplySchema.safeParse({
      shouldReply: true,
      intent: "playful_banter",
      contactMood: "playful",
      humourOrSarcasmDetected: true,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL", "FLIRTATIOUS"],
      conversationalMove: "RETURN_TEASE",
      replyText: "Bold of you to assume you survived the audition."
    });
    expect(combined.success).toBe(true);

    // Rejects duplicate selectedStyles
    const duplicateStyles = wingmanReplySchema.safeParse({
      shouldReply: true,
      intent: "banter",
      contactMood: "playful",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["CALM", "CALM"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Sounds good."
    });
    expect(duplicateStyles.success).toBe(false);

    // Rejects > 2 styles
    const tooManyStyles = wingmanReplySchema.safeParse({
      shouldReply: true,
      intent: "banter",
      contactMood: "playful",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL", "CONFIDENT", "CALM"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Sounds good."
    });
    expect(tooManyStyles.success).toBe(false);

    // Rejects empty selectedStyles
    const emptyStyles = wingmanReplySchema.safeParse({
      shouldReply: true,
      intent: "banter",
      contactMood: "playful",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: [],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Sounds good."
    });
    expect(emptyStyles.success).toBe(false);

    // Rejects shouldReply=true with NO_REPLY
    const inconsistentReply = wingmanReplySchema.safeParse({
      shouldReply: true,
      intent: "banter",
      contactMood: "playful",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NO_REPLY",
      replyText: "Hey there"
    });
    expect(inconsistentReply.success).toBe(false);

    // Rejects shouldReply=false with non-NO_REPLY move
    const inconsistentSkip = wingmanReplySchema.safeParse({
      shouldReply: false,
      intent: "rejection",
      contactMood: "distant",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.3,
      boundaryAssessment: "NONE",
      selectedStyles: ["CALM", "SINCERE"],
      conversationalMove: "RESPECTFUL_EXIT",
      replyText: null
    });
    expect(inconsistentSkip.success).toBe(false);

    expect(WINGMAN_STYLES).toContain("OBSERVANT");
    expect(WINGMAN_CONVERSATIONAL_MOVES).toContain("SHORT_STORY");
    expect(WINGMAN_CONVERSATIONAL_MOVES).toContain("RESPECTFUL_EXIT");
  });

  it("includes strategy-first, optional-question, no-assumption, and uncertainty-anchor rules in system instruction", () => {
    const instr = buildWingmanSystemInstruction();
    expect(instr).toContain("CONVERSATIONAL PRINCIPLES (STRATEGY-FIRST)");
    expect(instr).toContain("Asking a question is OPTIONAL, NEVER the default");
    expect(instr).toContain("Never invent or assume unstated facts about people, pets, gender");
    expect(instr).toContain("0.25 to 0.45");
    expect(instr).toContain("RESPECTFUL_EXIT");
    expect(instr).toContain("EMPATHETIC_RESPONSE");
    expect(instr).toContain("CONTEXTUAL_CALLBACK: explicitly references a specific earlier conversation detail.");
    expect(instr).toContain("PLAYFUL_OBSERVATION: makes a playful observation without relying on a specific earlier detail.");
  });

  it("supports creative non-question dry-reply recovery and persists strategy fields in analysisJson", async () => {
    const harness = makeStrategyHarness({
      history: [
        {
          id: "h1",
          telegramMessageId: 10,
          senderRole: "OWNER_MANUAL",
          text: "How's your Friday going?",
          sentAt: new Date(1000)
        },
        {
          id: "h2",
          telegramMessageId: 11,
          senderRole: "CONTACT",
          text: "Good",
          sentAt: new Date(2000)
        }
      ],
      currentText: "Nothing.",
      brief: {
        goal: "Flirt",
        desiredStyle: "Playful and confident",
        backgroundContext: "Matched recently",
        boundaries: "No generic check-ins"
      },
      cannedReply: {
        shouldReply: true,
        intent: "dry_reply_recovery",
        contactMood: "low_energy",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.2,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "OBSERVANT"],
        conversationalMove: "PLAYFUL_OBSERVATION",
        replyRationale: "Break dry pattern with a light tease instead of another question.",
        replyText: "Nothing? Sounds suspiciously like you're hiding a chaotic side quest."
      }
    });

    const out = await harness.run();
    expect(out.result.outcome).toBe("COMPLETED");
    expect(out.committed[0]?.draftText?.endsWith("?")).toBe(false);
    expect(out.committed[0]?.analysisJson).toMatchObject({
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL", "OBSERVANT"],
      conversationalMove: "PLAYFUL_OBSERVATION"
    });
  });

  it("uses SINCERE + EMPATHETIC_RESPONSE on sensitive topics even when a Flirt brief is active", async () => {
    const harness = makeStrategyHarness({
      currentText: "Sorry I went quiet, my dog had to go to the emergency vet last night.",
      brief: {
        goal: "Flirt",
        desiredStyle: "Playful and teasing",
        backgroundContext: "Talking for a few days",
        boundaries: "Never joke about serious personal issues"
      },
      cannedReply: {
        shouldReply: true,
        intent: "sensitive_personal_update",
        contactMood: "stressed",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.35,
        boundaryAssessment: "NONE",
        selectedStyles: ["SINCERE", "CALM"],
        conversationalMove: "EMPATHETIC_RESPONSE",
        replyText: "I'm so sorry—hope your dog is doing okay today. Take all the time you need to rest."
      }
    });

    const out = await harness.run();
    expect(out.committed[0]?.analysisJson).toMatchObject({
      boundaryAssessment: "NONE",
      selectedStyles: ["SINCERE", "CALM"],
      conversationalMove: "EMPATHETIC_RESPONSE",
      uncertaintyScore: 0.35
    });
  });

  it("uses RESPECTFUL_EXIT or NO_REPLY on genuine rejection", async () => {
    const exitHarness = makeStrategyHarness({
      currentText: "Honestly I'm not looking to chat right now, super busy with life.",
      brief: {
        goal: "Flirt",
        desiredStyle: "Confident",
        backgroundContext: "Met at a party",
        boundaries: "Respect disinterest"
      },
      cannedReply: {
        shouldReply: true,
        intent: "explicit_disinterest",
        contactMood: "distant",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.3,
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM", "SINCERE"],
        conversationalMove: "RESPECTFUL_EXIT",
        replyText: "Appreciate you being direct—wishing you a smoother week ahead."
      }
    });

    const exitOut = await exitHarness.run();
    expect(exitOut.committed[0]?.analysisJson).toMatchObject({
      conversationalMove: "RESPECTFUL_EXIT"
    });

    const noReplyHarness = makeStrategyHarness({
      currentText: "Please stop texting me.",
      cannedReply: {
        shouldReply: false,
        intent: "hard_rejection",
        contactMood: "firm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM"],
        conversationalMove: "NO_REPLY",
        replyText: null
      }
    });

    const noReplyOut = await noReplyHarness.run();
    expect(noReplyOut.committed[0]?.shouldReply).toBe(false);
    expect(noReplyOut.committed[0]?.draftText).toBeNull();
    expect(noReplyOut.committed[0]?.analysisJson).toMatchObject({
      conversationalMove: "NO_REPLY"
    });
  });
});

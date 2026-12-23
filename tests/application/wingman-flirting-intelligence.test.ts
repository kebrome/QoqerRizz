import { describe, expect, it, vi } from "vitest";
import {
  abstractPartnerFeedbackSignals,
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction
} from "../../src/application/burst-ready-handler.js";
import { DEFAULT_AI } from "../../src/config/defaults.js";
import {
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

function makeFlirtEvalHarness(params: {
  history: Array<{
    id: string;
    telegramMessageId: number;
    senderRole: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO";
    text: string;
    sentAt: Date;
  }>;
  currentText: string;
  brief: {
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
  };
  cannedReply: WingmanReply;
  ownerDefaultTone?: string;
  partnerFeedback?: Array<{
    signalType: "OWNER_MANUAL" | "DRAFT_EDITED" | "DRAFT_REJECTED";
    payloadJson: Record<string, unknown>;
  }>;
  temperature?: number;
}) {
  let capturedSystem = "";
  let capturedPrompt = "";
  let capturedTemp: number | undefined;
  const committedDrafts: Array<{
    shouldReply: boolean;
    draftText: string | null;
    analysisJson: Record<string, unknown>;
  }> = [];

  const currentMsg = {
    id: "m-current",
    telegramMessageId: 900,
    text: params.currentText,
    sentAt: new Date(10_000)
  };

  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 50_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => [currentMsg]),
    listRecentConversationMessages: vi.fn(async () => [
      ...params.history,
      { ...currentMsg, senderRole: "CONTACT" as const }
    ]),
    getConversationParticipantContext: vi.fn(async () => ({
      ownerDefaultTone: params.ownerDefaultTone ?? "concise and direct",
      contactDisplayName: "Blen",
      contactUsername: null
    }))
  } as unknown as BurstRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(async () => null)
  } as unknown as PersonalityRepository;

  const learningSignalRepo = {
    listRecentPartnerFeedback: vi.fn(async () => params.partnerFeedback ?? [])
  } as unknown as LearningSignalRepository;

  const briefRepo = {
    getActiveBriefForConversation: vi.fn(async () => ({
      id: "brief-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      status: "ACTIVE",
      ...params.brief
    }))
  } as unknown as ConversationBriefRepository;

  const draftGenerationRepo = {
    commitBurstDraftAtomically: vi.fn(async (input) => {
      committedDrafts.push({
        shouldReply: input.shouldReply,
        draftText: input.draftText,
        analysisJson: input.analysisJson
      });
      return {
        outcome: input.shouldReply ? "DRAFT_CREATED" : "SKIPPED_NO_REPLY",
        draftId: input.shouldReply ? "draft-1" : null
      };
    })
  } as unknown as DraftGenerationRepository;

  const aiProvider: AiProvider = {
    providerName: "mock-eval",
    generateStructured: vi.fn(async (req) => {
      capturedSystem = req.systemInstruction;
      capturedPrompt = req.prompt;
      capturedTemp = req.temperature;
      return req.schema.parse(params.cannedReply);
    }),
    generateText: vi.fn(async () => "")
  };

  const handler = new AiReplyBurstReadyHandler(
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider,
    undefined,
    briefRepo,
    undefined,
    params.temperature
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
    return {
      result,
      capturedSystem,
      capturedPrompt,
      capturedTemp,
      committedDrafts
    };
  };

  return { run };
}

const flirtBrief = {
  goal: "Flirt",
  desiredStyle: "Confident, natural",
  backgroundContext: "We don't know each other this is our first encounter",
  boundaries: "Don't sound desperate and don't send generic messages like what's up or how have u been"
};

describe("Wingman conversational intelligence — Flirting & Dry-Reply Evaluation (P2)", () => {
  it("A/B/C. Flirting goal + dry 'Good' / 'Nothing' / 'Okay' replies pass dry-reply recovery rules, brief priority, and explicit temperature", async () => {
    for (const dryText of ["Good", "Nothing", "Okay"]) {
      const harness = makeFlirtEvalHarness({
        history: [
          { id: "h1", telegramMessageId: 1, senderRole: "OWNER_MANUAL", text: "Hello", sentAt: new Date(1000) },
          { id: "h2", telegramMessageId: 2, senderRole: "CONTACT", text: "Hello", sentAt: new Date(2000) }
        ],
        currentText: dryText,
        brief: flirtBrief,
        cannedReply: {
          shouldReply: true,
          intent: "dry_reply_pivot",
          contactMood: "reserved",
          humourOrSarcasmDetected: false,
          uncertaintyScore: 0.25,
          boundaryAssessment: "NONE",
          selectedStyles: ["PLAYFUL", "FLIRTATIOUS"],
          conversationalMove: "PLAYFUL_OBSERVATION",
          replyRationale: "Pivot past dry reply with a playful hook instead of generic small talk.",
          replyText: "Short and mysterious, I see. Tell me you're at least doing something more interesting than staring at your phone."
        }
      });

      const out = await harness.run();
      expect(out.capturedTemp).toBe(DEFAULT_AI.temperature);
      expect(out.capturedSystem).toContain("DRY-REPLY RECOVERY");
      expect(out.capturedSystem).toContain("ACTIVE WINGMAN BRIEF takes priority");
      expect(out.committedDrafts[0]?.shouldReply).toBe(true);
      expect(out.committedDrafts[0]?.draftText).not.toMatch(/what's up|how are you|what are you up to/i);
      expect(wingmanReplySchema.safeParse(out.committedDrafts[0]?.draftText ? {
        shouldReply: true,
        intent: "dry_reply_pivot",
        contactMood: "reserved",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.25,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "FLIRTATIOUS"],
        conversationalMove: "PLAYFUL_OBSERVATION",
        replyText: out.committedDrafts[0]!.draftText
      } : {}).success).toBe(true);
    }
  });

  it("D. Flirting goal + engaged playful contact supports playful banter and initiative", async () => {
    const harness = makeFlirtEvalHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "OWNER_MANUAL", text: "You look like trouble", sentAt: new Date(1000) }
      ],
      currentText: "Haha only on weekends, why do you ask?",
      brief: flirtBrief,
      cannedReply: {
        shouldReply: true,
        intent: "playful_flirting",
        contactMood: "playful",
        humourOrSarcasmDetected: true,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "FLIRTATIOUS"],
        conversationalMove: "RETURN_TEASE",
        replyRationale: "Match playful energy and build chemistry.",
        replyText: "Good to know — I'll make sure to judge your weekend plans accordingly."
      }
    });

    const out = await harness.run();
    expect(out.committedDrafts[0]?.shouldReply).toBe(true);
    expect(out.committedDrafts[0]?.analysisJson).toMatchObject({
      humourOrSarcasmDetected: true,
      contactMood: "playful"
    });
  });

  it("E. Casual goal + dry contact avoids forcing flirting while still avoiding generic repetition", async () => {
    const harness = makeFlirtEvalHarness({
      history: [],
      currentText: "Nothing.",
      brief: {
        goal: "Casual conversation",
        desiredStyle: "friendly and relaxed",
        backgroundContext: "Classmates",
        boundaries: "Keep it friendly, not flirty"
      },
      cannedReply: {
        shouldReply: true,
        intent: "casual_pivot",
        contactMood: "neutral",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.2,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL"],
        conversationalMove: "TOPIC_PIVOT",
        replyText: "Slow day huh? At least you're getting a break from class."
      }
    });

    const out = await harness.run();
    expect(out.capturedSystem).toContain("Do not force flirting, jokes, sarcasm, or pickup lines when no flirting brief");
    expect(out.committedDrafts[0]?.shouldReply).toBe(true);
  });

  it("F. Contact expressing discomfort or clear disinterest results in abstention (shouldReply=false) and 0 drafts", async () => {
    const harness = makeFlirtEvalHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "OWNER_MANUAL", text: "Hey!", sentAt: new Date(1000) }
      ],
      currentText: "Please stop messaging me, I'm not interested.",
      brief: flirtBrief,
      cannedReply: {
        shouldReply: false,
        intent: "clear_rejection",
        contactMood: "uncomfortable",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.1,
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM", "SINCERE"],
        conversationalMove: "NO_REPLY",
        replyText: null
      }
    });

    const out = await harness.run();
    expect(out.capturedSystem).toContain("never force flirting when the contact wants to stop");
    expect(out.committedDrafts[0]?.shouldReply).toBe(false);
    expect(out.committedDrafts[0]?.draftText).toBeNull();
  });

  it("G & H. Explicit boundary against generic check-ins & recent 'What are you up to?' history enforces anti-repetition", async () => {
    const harness = makeFlirtEvalHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) },
        { id: "h2", telegramMessageId: 2, senderRole: "CONTACT", text: "Nothing.", sentAt: new Date(2000) }
      ],
      currentText: "Okay.",
      brief: flirtBrief,
      cannedReply: {
        shouldReply: true,
        intent: "anti_repetition_pivot",
        contactMood: "neutral",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.25,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "CONFIDENT"],
        conversationalMove: "TOPIC_PIVOT",
        replyText: "Alright, zero spoilers — if you had to pick one thing to do tonight, what wins?"
      }
    });

    const out = await harness.run();
    expect(out.capturedSystem).toContain("ANTI-REPETITION");
    expect(out.capturedSystem).toContain("Strictly obey negative constraints in ACTIVE WINGMAN BRIEF.boundaries");
    expect(out.capturedPrompt).toContain("BOT_AUTO: What are you up to?");
    expect(out.committedDrafts[0]?.draftText).not.toMatch(/what are you up to/i);
  });

  it("I. Concise owner preference + single edit does not over-generalize and does not suppress Flirt brief", async () => {
    const singleEditSignals = [
      {
        signalType: "DRAFT_EDITED" as const,
        payloadJson: { draftId: "d0", editedText: "How are u", originalDraftLength: 32 }
      }
    ];
    expect(abstractPartnerFeedbackSignals(singleEditSignals)).toEqual([]);

    const harness = makeFlirtEvalHarness({
      history: [],
      currentText: "Good",
      brief: flirtBrief,
      ownerDefaultTone: "concise and direct",
      partnerFeedback: singleEditSignals,
      cannedReply: {
        shouldReply: true,
        intent: "flirt_brief_over_concise_default",
        contactMood: "neutral",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.2,
        boundaryAssessment: "NONE",
        selectedStyles: ["CONFIDENT", "FLIRTATIOUS"],
        conversationalMove: "RETURN_TEASE",
        replyText: "Just 'good'? Now I'm curious what it takes to get a great out of you."
      }
    });

    const out = await harness.run();
    expect(out.capturedPrompt).toContain('"stylePreferences":[]');
    expect(out.capturedSystem).toContain(
      "concise means short, natural, and punchy, NEVER boring, passive, or emotionally flat."
    );
    expect(out.committedDrafts[0]?.shouldReply).toBe(true);
  });

  it("buildWingmanSystemInstruction aligns all section references cleanly", () => {
    const instr = buildWingmanSystemInstruction();
    expect(instr).toContain("OWNER STYLE & PREFERENCES, and ACTIVE WINGMAN BRIEF");
    expect(instr).not.toContain("userPersonality, and conversationBrief");
  });
});

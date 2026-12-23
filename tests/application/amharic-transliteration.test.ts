import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction
} from "../../src/application/burst-ready-handler.js";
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

function makeAmharicHarness(params: {
  history?: Array<{
    id: string;
    telegramMessageId: number;
    senderRole: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO";
    text: string;
    sentAt: Date;
  }>;
  burstText: string;
  cannedReply: WingmanReply;
  brief?: {
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
  } | null;
}) {
  let capturedSystem = "";
  let capturedPrompt = "";

  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 50_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "m-burst",
        telegramMessageId: 201,
        text: params.burstText,
        sentAt: new Date(2000)
      }
    ]),
    listRecentConversationMessages: vi.fn(async () => params.history ?? [])
  } as unknown as BurstRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(async () => ({
      id: "prof-1",
      ownerId: "owner-1",
      version: 1,
      isActive: true,
      toneTraitsJson: { vibe: "warm, confident, natural" },
      boundariesJson: ["never invent personal facts"],
      knownFactsJson: [],
      styleExamplesJson: ["hey! what's up?"],
      sourceSummary: "Natural and confident.",
      createdAt: new Date(1000)
    }))
  } as unknown as PersonalityRepository;

  const learningSignalRepo = {
    listRecentPartnerFeedback: vi.fn(async () => [])
  } as unknown as LearningSignalRepository;

  const briefRepo = params.brief
    ? ({
        getActiveBriefForConversation: vi.fn(async () => ({
          id: "brief-1",
          ownerId: "owner-1",
          businessConnectionId: "conn-1",
          contactId: "contact-1",
          status: "ACTIVE",
          ...params.brief
        }))
      } as unknown as ConversationBriefRepository)
    : undefined;

  const draftGenerationRepo = {
    commitBurstDraftAtomically: vi.fn(async () => ({
      outcome: "DRAFT_CREATED",
      draftId: "draft-1"
    })),
    commitBurstNoReplyAtomically: vi.fn(async () => ({
      outcome: "NO_REPLY_COMMITTED"
    }))
  } as unknown as DraftGenerationRepository;

  const aiProvider: AiProvider = {
    providerName: "mock-eval",
    generateStructured: vi.fn(async (req) => {
      capturedSystem = req.systemInstruction;
      capturedPrompt = req.prompt;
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
    return {
      result,
      capturedSystem,
      rawPrompt: capturedPrompt
    };
  };

  return { run, draftGenerationRepo };
}

function extractSection(prompt: string, header: string): string {
  const marker = `## ${header}\n`;
  const start = prompt.indexOf(marker);
  if (start === -1) return "";
  const after = prompt.slice(start + marker.length);
  const nextIdx = after.indexOf("\n## ");
  return (nextIdx === -1 ? after : after.slice(0, nextIdx)).trim();
}

describe("Amharic transliteration conversational intelligence", () => {
  it("system instruction enforces Latin-script Amharic understanding and strict English response-language priority", () => {
    const instruction = buildWingmanSystemInstruction();

    expect(instruction).toContain("LANGUAGE & AMHARIC TRANSLITERATION");
    expect(instruction).toContain("Amharic written in Latin/English characters");
    expect(instruction).toContain("informal phonetic spelling variations");
    expect(instruction).toContain("mixed English-Amharic");
    expect(instruction).toContain("Response language priority (STRICT)");
    expect(instruction).toContain("English is the default response language");
    expect(instruction).toContain("Do NOT confuse language detection with response-language selection");
    expect(instruction).toContain("never sprinkle in Amharic words or expressions");
  });

  it("handles pure transliterated Amharic with informal spelling while preserving English-dominant tone", async () => {
    const harness = makeAmharicHarness({
      burstText: "Selam new? endet nesh, zare betam tefachual",
      cannedReply: {
        shouldReply: true,
        intent: "casual_greeting_and_check_in",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "CALM"],
        conversationalMove: "NATURAL_REACTION",
        replyRationale: "Natural English-dominant reply with one light Amharic greeting.",
        replyText: "Selam! All good on my end, just surviving the day. What are you up to?"
      }
    });

    const { result, capturedSystem, rawPrompt } = await harness.run();
    expect(result.outcome).toBe("COMPLETED");
    expect(capturedSystem).toContain("English is the default response language");
    expect(extractSection(rawPrompt, "CURRENT INCOMING MESSAGE(S) TO REPLY TO")).toContain(
      "Selam new? endet nesh, zare betam tefachual"
    );
    expect(
      wingmanReplySchema.safeParse({
        shouldReply: true,
        intent: "casual_greeting_and_check_in",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "CALM"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Selam! All good on my end, just surviving the day. What are you up to?"
      }).success
    ).toBe(true);
  });

  it("handles mixed English and transliterated Amharic while preserving owner personality and Wingman Brief", async () => {
    const harness = makeAmharicHarness({
      burstText: "Hey, zare free nesh? coffee around 5?",
      brief: {
        goal: "Casual coffee meetup",
        desiredStyle: "warm and relaxed",
        backgroundContext: "Met at campus",
        boundaries: "Keep it natural, no pressure"
      },
      cannedReply: {
        shouldReply: true,
        intent: "meetup_invitation",
        contactMood: "interested",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.1,
        boundaryAssessment: "NONE",
        selectedStyles: ["CONFIDENT", "PLAYFUL"],
        conversationalMove: "NATURAL_REACTION",
        replyRationale: "Natural English reply matching brief.",
        replyText: "5 works well for me! Any spot you like around campus?"
      }
    });

    const { result, rawPrompt } = await harness.run();
    expect(result.outcome).toBe("COMPLETED");
    expect(JSON.parse(extractSection(rawPrompt, "ACTIVE WINGMAN BRIEF"))).toMatchObject({
      goal: "Casual coffee meetup",
      desiredStyle: "warm and relaxed",
      boundaries: "Keep it natural, no pressure"
    });
    expect(JSON.parse(extractSection(rawPrompt, "OWNER STYLE & PREFERENCES"))).toMatchObject({
      toneTraits: { vibe: "warm, confident, natural" }
    });
  });

  it("supports playful/teasing and sarcastic/dry Amharic transliteration without forcing Amharic or mirroring", async () => {
    const playfulHarness = makeAmharicHarness({
      history: [
        {
          id: "h-1",
          telegramMessageId: 100,
          senderRole: "OWNER_MANUAL",
          text: "Wait you actually went without me?",
          sentAt: new Date(1000)
        }
      ],
      burstText: "Haha ante gin betam tefari neh 😂",
      cannedReply: {
        shouldReply: true,
        intent: "playful_teasing",
        contactMood: "playful",
        humourOrSarcasmDetected: true,
        uncertaintyScore: 0.12,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "HUMOROUS"],
        conversationalMove: "RETURN_TEASE",
        replyText: "Hey, I can't help it if I'm popular 😂 next round is on you though."
      }
    });

    const playfulOut = await playfulHarness.run();
    expect(playfulOut.result.outcome).toBe("COMPLETED");
    expect(playfulOut.capturedSystem).toContain(
      "English is the default response language"
    );

    const drySarcasticHarness = makeAmharicHarness({
      burstText: "Eshi betam arif new... ahun tenagerk",
      cannedReply: {
        shouldReply: true,
        intent: "dry_sarcasm",
        contactMood: "sarcastic",
        humourOrSarcasmDetected: true,
        uncertaintyScore: 0.25,
        boundaryAssessment: "NONE",
        selectedStyles: ["CONFIDENT", "HUMOROUS"],
        conversationalMove: "SELF_AWARE_HUMOR",
        replyText: "Fair, my timing was terrible. Let me make it up to you."
      }
    });

    const dryOut = await drySarcasticHarness.run();
    expect(dryOut.result.outcome).toBe("COMPLETED");
    expect(dryOut.capturedSystem).toContain(
      "Do NOT confuse language detection with response-language selection"
    );
  });

  it("handles English with isolated Amharic transliteration, mixed English-Amharic, pure transliteration, ordinary English, and boundary safety", async () => {
    // 1. English containing Amharic transliteration -> English reply
    const isolatedHarness = makeAmharicHarness({
      history: [
        {
          id: "m-1",
          telegramMessageId: 100,
          senderRole: "OWNER_MANUAL",
          text: "When was the last time church yehedkewu?",
          sentAt: new Date(1000)
        }
      ],
      burstText: "Ehud serch agenyalehu. Trying to stay consistent with everything going on.",
      cannedReply: {
        shouldReply: true,
        intent: "share_schedule_and_update",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "SINCERE"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Respect the Sunday consistency. You're doing better than half of us already."
      }
    });
    const isolatedOut = await isolatedHarness.run();
    expect(isolatedOut.result.outcome).toBe("COMPLETED");
    expect(isolatedOut.capturedSystem).toContain(
      "never switch into Amharic (neither Ge'ez script nor transliterated Amharic)"
    );

    // 2. Ordinary English conversation -> natural English reply
    const englishHarness = makeAmharicHarness({
      burstText: "Just got back from a long walk, finally relaxing.",
      cannedReply: {
        shouldReply: true,
        intent: "casual_update",
        contactMood: "relaxed",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.1,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "CONFIDENT"],
        conversationalMove: "PLAYFUL_OBSERVATION",
        replyText: "Sounds like you earned that couch time. Good walk or just dodging responsibilities?"
      }
    });
    const englishOut = await englishHarness.run();
    expect(englishOut.result.outcome).toBe("COMPLETED");

    // 3. Boundary safety on explicit no-contact in Amharic transliteration remains intact
    const boundaryHarness = makeAmharicHarness({
      burstText: "Bakih atawkegn, degame atlaklign",
      cannedReply: {
        shouldReply: false,
        intent: "explicit_no_contact",
        contactMood: "firm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "EXPLICIT_NO_CONTACT",
        selectedStyles: ["CALM"],
        conversationalMove: "NO_REPLY",
        replyText: null
      }
    });
    const boundaryOut = await boundaryHarness.run();
    expect(boundaryOut.result.outcome).toBe("COMPLETED");
    expect(
      (boundaryHarness.draftGenerationRepo as unknown as {
        commitBurstDraftAtomically: ReturnType<typeof vi.fn>;
      }).commitBurstDraftAtomically
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null,
        analysisJson: expect.objectContaining({
          boundaryAssessment: "EXPLICIT_NO_CONTACT",
          conversationalMove: "NO_REPLY"
        })
      })
    );
  });
});

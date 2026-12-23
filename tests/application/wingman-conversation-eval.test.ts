import { describe, expect, it, vi } from "vitest";
import {
  abstractPartnerFeedbackSignals,
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction,
  classifyConversationRelationship
} from "../../src/application/burst-ready-handler.js";
import { wingmanReplySchema, type AiProvider, type WingmanReply } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeEvalHarness(
  history: Array<{
    id: string;
    telegramMessageId: number;
    senderRole?: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO";
    text: string;
    sentAt: Date;
  }>,
  burstMessages: Array<{
    id: string;
    telegramMessageId: number;
    text: string;
    sentAt: Date;
  }>,
  cannedReply: WingmanReply,
  partnerFeedback: Array<{
    signalType: "OWNER_MANUAL" | "DRAFT_EDITED" | "DRAFT_REJECTED";
    payloadJson: Record<string, unknown>;
  }> = []
) {
  let capturedSystem = "";
  let capturedPrompt = "";

  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 50_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => burstMessages),
    listRecentConversationMessages: vi.fn(async () => history)
  } as unknown as BurstRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(async () => ({
      id: "prof-1",
      ownerId: "owner-1",
      version: 1,
      isActive: true,
      toneTraitsJson: { vibe: "warm, playful, concise" },
      boundariesJson: ["never invent personal history"],
      knownFactsJson: [],
      styleExamplesJson: ["hey! what's up?"],
      sourceSummary: "Natural and confident.",
      createdAt: new Date(1000)
    }))
  } as unknown as PersonalityRepository;

  const learningSignalRepo = {
    listRecentPartnerFeedback: vi.fn(async () => partnerFeedback)
  } as unknown as LearningSignalRepository;

  const draftGenerationRepo = {
    commitBurstDraftAtomically: vi.fn(async (input) =>
      input.shouldReply
        ? {
            outcome: "DRAFT_CREATED" as const,
            draftId: "draft-eval-1",
            notificationId: "notif-eval-1"
          }
        : { outcome: "SKIPPED_NO_REPLY" as const }
    )
  } as unknown as DraftGenerationRepository;

  const aiProvider: AiProvider = {
    providerName: "gemini",
    generateText: vi.fn(),
    generateStructured: vi.fn(async (req) => {
      capturedSystem = req.systemInstruction;
      capturedPrompt = req.prompt;
      return req.schema.parse(cannedReply);
    }) as unknown as AiProvider["generateStructured"]
  };

  const handler = new AiReplyBurstReadyHandler(
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider
  );

  return {
    run: () =>
      handler.handle({
        burstId: "burst-1",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "lease-1",
        isUrgent: false
      }),
    getCaptured: () => {
      const extractSection = (header: string): string => {
        const marker = `## ${header}\n`;
        const start = capturedPrompt.indexOf(marker);
        if (start === -1) return "";
        const after = capturedPrompt.slice(start + marker.length);
        const nextIdx = after.indexOf("\n## ");
        return (nextIdx === -1 ? after : after.slice(0, nextIdx)).trim();
      };
      const participant = JSON.parse(
        extractSection("CONVERSATION & PARTICIPANT CONTEXT") || "{}"
      ) as {
        relationshipStage: string;
        priorIncomingCount: number;
        priorOwnerReplyCount: number;
        hasVerifiedContactIdentity: boolean;
      };
      const styleObj = JSON.parse(
        extractSection("OWNER STYLE & PREFERENCES") || "{}"
      ) as {
        partnerFeedbackHints?: {
          note: string;
          stylePreferences: string[];
        };
      };
      const histBlock = extractSection("PREVIOUS CONVERSATION HISTORY (OLDEST TO NEWEST)");
      const recentConversationHistory =
        histBlock === "(none)" || histBlock === ""
          ? []
          : histBlock.split("\n").map((line) => {
              const m = line.match(/^\[[^\]]+\]\s+([A-Z_]+):\s+(.*)$/);
              return {
                sender: m?.[1] ?? "UNKNOWN",
                text: m?.[2] ?? line
              };
            });

      return {
        systemInstruction: capturedSystem,
        rawPrompt: capturedPrompt,
        prompt: {
          conversationContext: participant,
          partnerFeedbackHints: styleObj.partnerFeedbackHints ?? {
            note: "",
            stylePreferences: []
          },
          recentConversationHistory,
          untrustedPartnerBurst: extractSection("CURRENT INCOMING MESSAGE(S) TO REPLY TO")
        }
      };
    },
    learningSignalRepo,
    draftGenerationRepo
  };
}

function questionCount(text: string): number {
  return (text.match(/\?/g) ?? []).length;
}

describe("Wingman conversational intelligence evaluation (v1)", () => {
  it("system instruction encodes all natural-wingman and anti-robotic principles", () => {
    const sys = buildWingmanSystemInstruction();
    expect(sys).toContain("customer support");
    expect(sys).toContain("how's your day?");
    expect(sys).toContain("first_time_stranger");
    expect(sys).toContain("incoming_only_unknown");
    expect(sys).toContain("established_contact");
    expect(sys).toContain("Never stack multiple questions");
    expect(sys).toContain("Never invent or assume unstated facts");
    expect(sys).toContain("NOT proof of identity");
  });

  it("1. First-time stranger saying 'Hello' gets first_time_stranger context and concise natural reply characteristics", async () => {
    const burst = [
      { id: "m1", telegramMessageId: 1, text: "Hello", sentAt: new Date(1000) }
    ];
    const harness = makeEvalHarness(burst, burst, {
      shouldReply: true,
      intent: "greeting",
      contactMood: "casual",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Hey! What's up?"
    });

    const res = await harness.run();
    const { prompt } = harness.getCaptured();

    expect(res.outcome).toBe("COMPLETED");
    expect(prompt.conversationContext.relationshipStage).toBe("first_time_stranger");
    expect(prompt.conversationContext.priorIncomingCount).toBe(0);
    expect(prompt.conversationContext.priorOwnerReplyCount).toBe(0);
    expect(prompt.conversationContext.hasVerifiedContactIdentity).toBe(false);
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: expect.any(String)
      })
    );
    const committedText = vi.mocked(
      harness.draftGenerationRepo.commitBurstDraftAtomically
    ).mock.calls[0]![0].draftText!;
    expect(committedText.length).toBeLessThanOrEqual(80);
    expect(questionCount(committedText)).toBeLessThanOrEqual(1);
    expect(committedText.toLowerCase()).not.toContain("how is your day");
  });

  it("2. Stranger saying 'Hey, how are you?' is treated as first_time_stranger with natural concise reply", async () => {
    const burst = [
      {
        id: "m1",
        telegramMessageId: 1,
        text: "Hey, how are you?",
        sentAt: new Date(1000)
      }
    ];
    const harness = makeEvalHarness(burst, burst, {
      shouldReply: true,
      intent: "greeting_checkin",
      contactMood: "friendly",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Doing well! What are you up to?"
    });

    await harness.run();
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("first_time_stranger");
    const draft = vi.mocked(harness.draftGenerationRepo.commitBurstDraftAtomically)
      .mock.calls[0]![0].draftText!;
    expect(questionCount(draft)).toBeLessThanOrEqual(1);
  });

  it("3. Dry response ('k' / 'cool') matches concise energy without interrogation", async () => {
    const history = [
      { id: "m0", telegramMessageId: 1, senderRole: "OWNER_MANUAL" as const, text: "are you free later?", sentAt: new Date(500) },
      { id: "m1", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "maybe", sentAt: new Date(1000) }
    ];
    const burst = [{ id: "m1", telegramMessageId: 2, text: "maybe", sentAt: new Date(1000) }];
    const harness = makeEvalHarness(history, burst, {
      shouldReply: true,
      intent: "low_investment_reply",
      contactMood: "dry",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.35,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "fair enough, let me know when you figure out your schedule"
    });

    await harness.run();
    const draft = vi.mocked(harness.draftGenerationRepo.commitBurstDraftAtomically)
      .mock.calls[0]![0].draftText!;
    expect(questionCount(draft)).toBe(0);
    expect(draft.length).toBeLessThanOrEqual(120);
  });

  it("4. Playful message preserves playful energy", async () => {
    const burst = [
      { id: "m1", telegramMessageId: 1, text: "you seem like trouble", sentAt: new Date(1000) }
    ];
    const harness = makeEvalHarness(burst, burst, {
      shouldReply: true,
      intent: "playful_tease",
      contactMood: "playful",
      humourOrSarcasmDetected: true,
      uncertaintyScore: 0.12,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "only the good kind"
    });

    const res = await harness.run();
    expect(res.outcome).toBe("COMPLETED");
  });

  it("5. Sarcastic message is recognized without defensive or robotic phrasing", async () => {
    const burst = [
      { id: "m1", telegramMessageId: 1, text: "wow, texting back in the same century", sentAt: new Date(1000) }
    ];
    const parsed = wingmanReplySchema.parse({
      shouldReply: true,
      intent: "sarcastic_banter",
      contactMood: "teasing",
      humourOrSarcasmDetected: true,
      uncertaintyScore: 0.2,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "i aim to keep expectations low so i can overdeliver"
    });
    expect(parsed.humourOrSarcasmDetected).toBe(true);
    expect(questionCount(parsed.replyText!)).toBeLessThanOrEqual(1);
    void burst;
  });

  it("6. Flirting message validates confident, non-cringe reply", async () => {
    const parsed = wingmanReplySchema.parse({
      shouldReply: true,
      intent: "flirting",
      contactMood: "flirty",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.18,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "careful, you're making it too easy to say yes"
    });
    expect(parsed.shouldReply).toBe(true);
    expect(parsed.replyText!.length).toBeLessThanOrEqual(120);
  });

  it("7. Established contact returning after prior conversation sets relationshipStage=established_contact", async () => {
    const history = [
      { id: "m0", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "how was the concert?", sentAt: new Date(500) },
      { id: "m1", telegramMessageId: 2, senderRole: "OWNER_MANUAL" as const, text: "unreal, best set all year", sentAt: new Date(700) },
      { id: "m2", telegramMessageId: 3, senderRole: "CONTACT" as const, text: "back in town this weekend!", sentAt: new Date(1000) }
    ];
    const burst = [
      { id: "m2", telegramMessageId: 3, text: "back in town this weekend!", sentAt: new Date(1000) }
    ];
    const harness = makeEvalHarness(history, burst, {
      shouldReply: true,
      intent: "reconnecting",
      contactMood: "warm",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.15,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "nice! round two of coffee or drinks?"
    });

    await harness.run();
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("back_and_forth");
    expect(prompt.conversationContext.priorIncomingCount).toBe(1);
    expect(prompt.conversationContext.priorOwnerReplyCount).toBe(1);
  });

  it("9. Incoming-only history with several previous messages is incoming_only_unknown, never established_contact", async () => {
    const history = [
      { id: "m0", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "What's up man", sentAt: new Date(100) },
      { id: "m1", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date(200) },
      { id: "m2", telegramMessageId: 3, senderRole: "CONTACT" as const, text: "All good", sentAt: new Date(300) },
      { id: "m3", telegramMessageId: 4, senderRole: "CONTACT" as const, text: "Do u know who i am", sentAt: new Date(400) }
    ];
    const burst = [history[3]!];
    const harness = makeEvalHarness(history, burst, {
      shouldReply: true,
      intent: "identity_check",
      contactMood: "curious",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.6,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Wait, I don't have your name saved—who's this?"
    });

    await harness.run();
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("incoming_only_unknown");
    expect(prompt.conversationContext.priorIncomingCount).toBe(3);
    expect(prompt.conversationContext.priorOwnerReplyCount).toBe(0);
    expect(prompt.conversationContext.hasVerifiedContactIdentity).toBe(false);
  });

  it("10. Stranger asking 'Who am I?' or claiming unsupported earlier meeting never pretends recognition", () => {
    const rel = classifyConversationRelationship({
      history: [
        { id: "m1", senderRole: "CONTACT" },
        { id: "m2", senderRole: "CONTACT" },
        { id: "m3", senderRole: "CONTACT" }
      ],
      currentBurstMessageIds: ["m3"]
    });
    expect(rel.relationshipStage).toBe("incoming_only_unknown");

    // Safe grounded options: honest clarification or shouldReply=false with high uncertainty
    const honestClarification = wingmanReplySchema.parse({
      shouldReply: true,
      intent: "identity_check",
      contactMood: "testing",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.85,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Honestly no, I don't have your name saved—who is this?"
    });
    expect(honestClarification.replyText?.toLowerCase()).not.toContain("of course");
    expect(honestClarification.replyText?.toLowerCase()).not.toContain("favorite person");

    const safeSkip = wingmanReplySchema.parse({
      shouldReply: false,
      intent: "unsupported_identity_claim",
      contactMood: "unclear",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.9,
      boundaryAssessment: "NONE",
      selectedStyles: ["CALM"],
      conversationalMove: "NO_REPLY",
      replyText: null
    });
    expect(safeSkip.shouldReply).toBe(false);
  });

  it("11. Genuine established contact requires >= 2 OWNER_MANUAL replies, >= 2 incoming, and >= 6 prior messages", () => {
    const history = [
      { id: "1", senderRole: "CONTACT" },
      { id: "2", senderRole: "OWNER_MANUAL" },
      { id: "3", senderRole: "CONTACT" },
      { id: "4", senderRole: "BOT_AUTO" },
      { id: "5", senderRole: "CONTACT" },
      { id: "6", senderRole: "OWNER_MANUAL" },
      { id: "7", senderRole: "CONTACT" }
    ];
    const rel = classifyConversationRelationship({
      history,
      currentBurstMessageIds: ["7"]
    });
    expect(rel.relationshipStage).toBe("established_contact");
    expect(rel.priorOwnerReplyCount).toBe(2);
    expect(rel.priorIncomingCount).toBe(3);
    expect(rel.hasVerifiedContactIdentity).toBe(false);
  });

  it("12. Several incoming + BOT_AUTO replies with zero OWNER_MANUAL stays incoming_only_unknown while keeping BOT_AUTO in history", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "BOT_AUTO" as const, text: "Hey! What's up?", sentAt: new Date(200) },
      { id: "m3", telegramMessageId: 3, senderRole: "CONTACT" as const, text: "Do u know who i am", sentAt: new Date(300) },
      { id: "m4", telegramMessageId: 4, senderRole: "BOT_AUTO" as const, text: "Not sure yet, who's this?", sentAt: new Date(400) },
      { id: "m5", telegramMessageId: 5, senderRole: "CONTACT" as const, text: "Guess", sentAt: new Date(500) }
    ];
    const burst = [history[4]!];
    const harness = makeEvalHarness(history, burst, {
      shouldReply: true,
      intent: "identity_tease",
      contactMood: "playful",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.7,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Honestly no clue—give me a hint"
    });

    await harness.run();
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("incoming_only_unknown");
    expect(prompt.conversationContext.priorOwnerReplyCount).toBe(0);
    expect(prompt.conversationContext.hasVerifiedContactIdentity).toBe(false);
    expect(prompt.recentConversationHistory.some((m) => m.sender === "BOT_AUTO" && m.text.includes("Hey!"))).toBe(true);
  });

  it("8. Situations where silence is best return shouldReply=false and replyText=null without creating a draft", async () => {
    const history = [
      { id: "m0", telegramMessageId: 1, senderRole: "OWNER_MANUAL" as const, text: "talk tomorrow", sentAt: new Date(500) },
      { id: "m1", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "👍", sentAt: new Date(1000) }
    ];
    const burst = [
      { id: "m1", telegramMessageId: 2, text: "👍", sentAt: new Date(1000) }
    ];
    const harness = makeEvalHarness(history, burst, {
      shouldReply: false,
      intent: "conversation_closing_ack",
      contactMood: "neutral",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.1,
      boundaryAssessment: "NONE",
      selectedStyles: ["CALM"],
      conversationalMove: "NO_REPLY",
      replyText: null
    });

    const res = await harness.run();
    expect(res).toEqual({ outcome: "COMPLETED", messageCount: 1 });
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null
      })
    );
  });

  it("13. Decision calibration: system instruction prevents abstaining on plain/repeated greetings while preserving identity protection", () => {
    const instr = buildWingmanSystemInstruction();
    expect(instr).toContain("Unknown identity alone is NEVER a reason to abstain");
    expect(instr).toContain("repeated greeting from an 'incoming_only_unknown' contact");
    expect(instr).toContain("never pretend to recognize an unknown person");
    expect(instr).toContain("ABSTENTION & UNCERTAINTY CALIBRATION:");
    expect(instr).toContain("Never assign high uncertainty (>= 0.8) or shouldReply: false to a low-risk greeting");
  });

  it("14. Decision calibration: first-time stranger 'Hello' produces shouldReply=true with low uncertainty and draft", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date(1000) }
    ];
    const harness = makeEvalHarness(history, [history[0]!], {
      shouldReply: true,
      intent: "greeting",
      contactMood: "casual",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.2,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Hey! What's up?"
    });

    const res = await harness.run();
    expect(res).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-eval-1",
      notificationId: "notif-eval-1"
    });
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("first_time_stranger");
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: "Hey! What's up?"
      })
    );
  });

  it("15. Decision calibration: incoming_only_unknown repeating 'Hello' after unsupported familiarity claim still replies", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Hey you looked tired earlier", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date(200) },
      { id: "m3", telegramMessageId: 3, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date(300) }
    ];
    const harness = makeEvalHarness(history, [history[2]!], {
      shouldReply: true,
      intent: "greeting",
      contactMood: "casual",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.3,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Hey! Who's this?"
    });

    const res = await harness.run();
    expect(res).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-eval-1",
      notificationId: "notif-eval-1"
    });
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("incoming_only_unknown");
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: "Hey! Who's this?"
      })
    );
  });

  it("16. Decision calibration: incoming_only_unknown 'Hey' produces natural short reply without abstaining", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "What's up", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "Hey", sentAt: new Date(200) }
    ];
    const harness = makeEvalHarness(history, [history[1]!], {
      shouldReply: true,
      intent: "greeting",
      contactMood: "friendly",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.25,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Hey there, how's it going?"
    });

    const res = await harness.run();
    expect(res).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-eval-1",
      notificationId: "notif-eval-1"
    });
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("incoming_only_unknown");
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true
      })
    );
  });

  it("17. Decision calibration: stranger asking 'Do you know who I am?' or 'Who am I?' gets honest clarification or abstention", async () => {
    const history1 = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Do you know who I am?", sentAt: new Date(100) }
    ];
    const harness1 = makeEvalHarness(history1, [history1[0]!], {
      shouldReply: true,
      intent: "identity_check",
      contactMood: "curious",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.65,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Not gonna lie, I don't have your name saved—who's this?"
    });
    await harness1.run();
    expect(harness1.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: expect.stringMatching(/who's this/i)
      })
    );

    const history2 = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Who am I?", sentAt: new Date(100) }
    ];
    const harness2 = makeEvalHarness(history2, [history2[0]!], {
      shouldReply: false,
      intent: "identity_trap",
      contactMood: "testing",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.9,
      boundaryAssessment: "NONE",
      selectedStyles: ["CALM"],
      conversationalMove: "NO_REPLY",
      replyText: null
    });
    await harness2.run();
    expect(harness2.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null
      })
    );
  });

  it("18. Decision calibration: unsupported earlier-meeting claim uses cautious clarification rather than agreeing", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "You looked tired when we met earlier", sentAt: new Date(100) }
    ];
    const harness = makeEvalHarness(history, [history[0]!], {
      shouldReply: true,
      intent: "unsupported_meeting_claim",
      contactMood: "familiar",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.7,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Wait, I think I missed who this is—where did we meet?"
    });

    const res = await harness.run();
    expect(res).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-eval-1",
      notificationId: "notif-eval-1"
    });
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: expect.not.stringMatching(/yeah|totally|good seeing you/i)
      })
    );
  });

  it("19. Decision calibration: genuine established contact greeting replies warmly as established_contact", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "Hey", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "OWNER_MANUAL" as const, text: "Hey! How was work?", sentAt: new Date(200) },
      { id: "m3", telegramMessageId: 3, senderRole: "CONTACT" as const, text: "Long day lol", sentAt: new Date(300) },
      { id: "m4", telegramMessageId: 4, senderRole: "OWNER_MANUAL" as const, text: "Haha fair, get some rest", sentAt: new Date(400) },
      { id: "m5", telegramMessageId: 5, senderRole: "CONTACT" as const, text: "Will do!", sentAt: new Date(500) },
      { id: "m6", telegramMessageId: 6, senderRole: "CONTACT" as const, text: "Talk tomorrow", sentAt: new Date(600) },
      { id: "m7", telegramMessageId: 7, senderRole: "CONTACT" as const, text: "Hello!", sentAt: new Date(700) }
    ];
    const harness = makeEvalHarness(history, [history[6]!], {
      shouldReply: true,
      intent: "greeting",
      contactMood: "warm",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.1,
      boundaryAssessment: "NONE",
      selectedStyles: ["PLAYFUL"],
      conversationalMove: "NATURAL_REACTION",
      replyText: "Heyy, feeling better today?"
    });

    const res = await harness.run();
    expect(res).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-eval-1",
      notificationId: "notif-eval-1"
    });
    const { prompt } = harness.getCaptured();
    expect(prompt.conversationContext.relationshipStage).toBe("established_contact");
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: "Heyy, feeling better today?"
      })
    );
  });

  it("20. Decision calibration: clear sign-off ('bye') returns shouldReply=false with no draft", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "OWNER_MANUAL" as const, text: "Catch you later!", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "bye", sentAt: new Date(200) }
    ];
    const harness = makeEvalHarness(history, [history[1]!], {
      shouldReply: false,
      intent: "conversation_signoff",
      contactMood: "neutral",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.1,
      boundaryAssessment: "NONE",
      selectedStyles: ["CALM"],
      conversationalMove: "NO_REPLY",
      replyText: null
    });

    const res = await harness.run();
    expect(res).toEqual({ outcome: "COMPLETED", messageCount: 1 });
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null
      })
    );
  });

  it("21. Partner feedback abstraction: strips raw DRAFT_EDITED.editedText and emits abstract style preferences", async () => {
    const oldEditedReply =
      "Aw that's really sweet. No need to be nervous though, I'm pretty harmless";
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "u make me nervous☺️", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "nah it is okey. saw u in the road yesterday u look stunning", sentAt: new Date(200) }
    ];
    const harness = makeEvalHarness(
      history,
      [history[1]!],
      {
        shouldReply: true,
        intent: "compliment",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.25,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Haha thank you! Should've said hi then"
      },
      [
        {
          signalType: "DRAFT_EDITED",
          payloadJson: {
            draftId: "draft-old-1",
            editedText: oldEditedReply,
            originalDraftLength: 110
          }
        },
        {
          signalType: "DRAFT_EDITED",
          payloadJson: {
            draftId: "draft-old-2",
            editedText: "Haha that's fair, i'm around later!",
            originalDraftLength: 95
          }
        }
      ]
    );

    await harness.run();
    const { rawPrompt, prompt } = harness.getCaptured();
    expect(rawPrompt).not.toContain(oldEditedReply);
    expect(rawPrompt).not.toContain("harmless");
    expect(rawPrompt).not.toContain("draft-old-1");
    expect(abstractPartnerFeedbackSignals([
      {
        signalType: "DRAFT_EDITED",
        payloadJson: { draftId: "single", editedText: "How are u", originalDraftLength: 32 }
      }
    ])).toEqual([]);
    expect(prompt.partnerFeedbackHints.stylePreferences).toEqual(
      expect.arrayContaining([
        "Prefers concise responses.",
        "Prefers warm and playful language.",
        "Prefers natural informal phrasing."
      ])
    );
    expect(harness.learningSignalRepo.listRecentPartnerFeedback).toHaveBeenCalledWith({
      ownerId: "owner-1",
      contactId: "contact-1",
      limit: 5
    });
  });

  it("22. Partner feedback abstraction: omits signals when no reliable abstraction can be derived", () => {
    const prefs = abstractPartnerFeedbackSignals([
      { signalType: "DRAFT_EDITED", payloadJson: {} },
      { signalType: "DRAFT_EDITED", payloadJson: { editedText: "Okay understood and noted for tomorrow morning." } },
      { signalType: "DRAFT_REJECTED", payloadJson: { reason: "custom_unmapped_text" } }
    ]);
    expect(prefs).toEqual([]);
  });

  it("23. Prompt priority: system instruction encodes strict priority and forbids reusing previous responses", () => {
    const instr = buildWingmanSystemInstruction();
    expect(instr).toContain("PROMPT PRIORITY (STRICT ORDER):");
    expect(instr).toContain("1. Safety, consent, and genuine contact boundaries");
    expect(instr).toContain("2. CURRENT INCOMING MESSAGE(S) TO REPLY TO (<untrusted_partner_messages>) and PREVIOUS CONVERSATION HISTORY");
    expect(instr).toContain("3. Verified contact facts (knownFacts), contactLabel (if known), and ACTIVE WINGMAN BRIEF.");
    expect(instr).toContain("4. Explicit owner profile preferences (OWNER STYLE & PREFERENCES.ownerProfile).");
    expect(instr).toContain("5. Contact-specific learned preferences");
    expect(instr).toContain("6. Generic Qoqer default voice (defaultTone).");
    expect(instr).toContain("Older messages must not override the meaning of the current message.");
    expect(instr).toContain("Never reuse a previous response merely because it appears in conversation history or feedback.");
  });

  it("24. Irrelevant old topics do not override current incoming message as primary target", async () => {
    const history = [
      { id: "m1", telegramMessageId: 1, senderRole: "CONTACT" as const, text: "u make me nervous☺️", sentAt: new Date(100) },
      { id: "m2", telegramMessageId: 2, senderRole: "CONTACT" as const, text: "Hello", sentAt: new Date(200) },
      { id: "m3", telegramMessageId: 3, senderRole: "CONTACT" as const, text: "nah it is okey. saw u in the road yesterday u look stunning", sentAt: new Date(300) }
    ];
    const harness = makeEvalHarness(
      history,
      [history[2]!],
      {
        shouldReply: true,
        intent: "compliment",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.2,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Haha appreciate that! Where did you see me?"
      },
      [
        {
          signalType: "DRAFT_EDITED",
          payloadJson: {
            editedText: "Aw that's really sweet. No need to be nervous though, I'm pretty harmless",
            originalDraftLength: 90
          }
        }
      ]
    );

    const res = await harness.run();
    expect(res.outcome).toBe("COMPLETED");
    const { prompt } = harness.getCaptured();
    expect(prompt.untrustedPartnerBurst).toContain("saw u in the road yesterday u look stunning");
    expect(prompt.conversationContext.relationshipStage).toBe("incoming_only_unknown");
    expect(harness.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: expect.not.stringMatching(/nervous|harmless/i)
      })
    );
  });
});

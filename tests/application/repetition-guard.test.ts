import { describe, expect, it, vi } from "vitest";
import { AiReplyBurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import { evaluateCandidateRepetition } from "../../src/application/repetition-guard.js";
import {
  AiProviderError,
  type AiProvider,
  type WingmanReply
} from "../../src/ports/ai-provider.js";
import type {
  AiQuotaCheckResult,
  AiRateLimitRepository,
  BurstRepository,
  ConversationBriefRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeHandlerHarness(params: {
  history: Array<{
    id: string;
    telegramMessageId: number;
    senderRole: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO";
    text: string;
    sentAt: Date;
  }>;
  currentText: string;
  briefBoundaries?: string | null;
  remainingLeaseMs?: number;
  responses: Array<WingmanReply | Error>;
  quotaResults?: AiQuotaCheckResult[];
  autoSend?: boolean;
}) {
  const capturedPrompts: string[] = [];
  const committed: Array<{
    shouldReply: boolean;
    draftText: string | null;
    analysisJson: Record<string, unknown>;
  }> = [];

  const currentMsg = {
    id: "m-current",
    telegramMessageId: 999,
    text: params.currentText,
    sentAt: new Date(50_000)
  };

  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: params.remainingLeaseMs ?? 50_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => [currentMsg]),
    listRecentConversationMessages: vi.fn(async () => [
      ...params.history,
      { ...currentMsg, senderRole: "CONTACT" as const }
    ]),
    getConversationParticipantContext: vi.fn(async () => ({
      ownerDefaultTone: "confident and warm",
      contactDisplayName: "Blen",
      contactUsername: null
    }))
  } as unknown as BurstRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(async () => null)
  } as unknown as PersonalityRepository;

  const learningSignalRepo = {
    listRecentPartnerFeedback: vi.fn(async () => [])
  } as unknown as LearningSignalRepository;

  const briefRepo = params.briefBoundaries !== undefined
    ? ({
        getActiveBriefForConversation: vi.fn(async () =>
          params.briefBoundaries === null
            ? null
            : {
                id: "brief-1",
                ownerId: "owner-1",
                businessConnectionId: "conn-1",
                contactId: "contact-1",
                status: "ACTIVE",
                goal: "Flirt",
                desiredStyle: "Confident, natural",
                backgroundContext: "First encounter",
                boundaries: params.briefBoundaries
              }
        )
      } as unknown as ConversationBriefRepository)
    : undefined;

  const draftGenerationRepo = {
    commitBurstDraftAtomically: vi.fn(async (input) => {
      committed.push({
        shouldReply: input.shouldReply,
        draftText: input.draftText,
        analysisJson: input.analysisJson
      });
      if (!input.shouldReply) {
        return { outcome: "SKIPPED_NO_REPLY" as const };
      }
      if (params.autoSend) {
        return {
          outcome: "AUTO_SEND_QUEUED" as const,
          draftId: "draft-1",
          outboxEventId: "outbox-1"
        };
      }
      return {
        outcome: "DRAFT_CREATED" as const,
        draftId: "draft-1"
      };
    })
  } as unknown as DraftGenerationRepository;

  let callIndex = 0;
  const aiProvider: AiProvider = {
    providerName: "mock-eval",
    generateStructured: vi.fn(async (req) => {
      capturedPrompts.push(req.prompt);
      const next = params.responses[callIndex++];
      if (!next) throw new Error("No more mocked AI responses");
      if (next instanceof Error) throw next;
      return req.schema.parse(next);
    }),
    generateText: vi.fn(async () => "")
  };

  const outboxQueue = {
    send: vi.fn(async () => undefined)
  };

  let quotaIdx = 0;
  const rateLimitRepo: AiRateLimitRepository = {
    consumeAiInferenceQuotaAtomically: vi.fn(async (): Promise<AiQuotaCheckResult> => {
      const q = params.quotaResults?.[quotaIdx++];
      return q ?? { allowed: true, ownerCount: quotaIdx, contactCount: quotaIdx };
    })
  };

  const handler = new AiReplyBurstReadyHandler(
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider,
    outboxQueue,
    briefRepo,
    params.quotaResults
      ? { repo: rateLimitRepo, ownerLimit24h: 100, contactLimit24h: 20 }
      : undefined
  );

  const run = () =>
    handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

  return { run, aiProvider, outboxQueue, rateLimitRepo, capturedPrompts, committed };
}

const makeReply = (replyText: string): WingmanReply => ({
  shouldReply: true,
  intent: "chat",
  contactMood: "neutral",
  humourOrSarcasmDetected: false,
  uncertaintyScore: 0.2,
  boundaryAssessment: "NONE",
  selectedStyles: ["PLAYFUL"],
  conversationalMove: "NATURAL_REACTION",
  replyText
});

describe("Phase 2.1 — Conversational Repetition Guard & Bounded Regeneration", () => {
  it("1 & 2. Rejects exact and semantic variations of repeated activity check-in questions", () => {
    const history = [
      {
        id: "h1",
        telegramMessageId: 1,
        senderRole: "BOT_AUTO" as const,
        text: "What are you up to?",
        sentAt: new Date(1000)
      }
    ];

    const exact = evaluateCandidateRepetition({
      candidateReply: "What are you up to?",
      recentOutgoingMessages: history,
      currentIncomingMessages: ["Nothing."]
    });
    expect(exact.rejected).toBe(true);
    expect(exact.reason).toBe("repeated_generic_activity_checkin");

    const semantic = evaluateCandidateRepetition({
      candidateReply: "Anything interesting happening right now?",
      recentOutgoingMessages: history,
      currentIncomingMessages: ["Okay."]
    });
    expect(semantic.rejected).toBe(true);
    expect(semantic.reason).toBe("repeated_generic_activity_checkin");
  });

  it("3, 4, & 5. Allows legitimate follow-ups, new-topic pivots after dry replies, and fresh playful flirting", () => {
    const history = [
      {
        id: "h1",
        telegramMessageId: 1,
        senderRole: "BOT_AUTO" as const,
        text: "What are you up to?",
        sentAt: new Date(1000)
      }
    ];

    expect(
      evaluateCandidateRepetition({
        candidateReply: "Oh nice! Who did you go see?",
        recentOutgoingMessages: history,
        currentIncomingMessages: ["Just got back from a concert!"]
      }).rejected
    ).toBe(false);

    expect(
      evaluateCandidateRepetition({
        candidateReply: "Short and mysterious, I see. Tell me you're at least plotting something fun.",
        recentOutgoingMessages: history,
        currentIncomingMessages: ["Nothing."]
      }).rejected
    ).toBe(false);

    expect(
      evaluateCandidateRepetition({
        candidateReply: "Dangerous answer — now I have to test if you're actually trouble.",
        recentOutgoingMessages: [
          { senderRole: "OWNER_MANUAL", text: "You look like trouble", sentAt: new Date(500) }
        ],
        currentIncomingMessages: ["Haha maybe"]
      }).rejected
    ).toBe(false);
  });

  it("6. Rejects generic check-ins prohibited by active Wingman Brief boundaries", () => {
    const res = evaluateCandidateRepetition({
      candidateReply: "Hey, what's up?",
      recentOutgoingMessages: [],
      currentIncomingMessages: ["Hello"],
      briefBoundaries: "Don't sound desperate and don't send generic messages like what's up"
    });
    expect(res.rejected).toBe(true);
    expect(res.reason).toBe("prohibited_generic_checkin_boundary");
  });

  it("7. First candidate rejected -> regenerates once with correction instruction -> second accepted", async () => {
    const harness = makeHandlerHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
      ],
      currentText: "Nothing.",
      responses: [
        makeReply("So what are you doing right now?"),
        makeReply("Short and mysterious, I see. Tell me you're at least doing something fun later.")
      ]
    });

    const result = await harness.run();
    expect(result.outcome).toBe("COMPLETED");
    expect(harness.aiProvider.generateStructured).toHaveBeenCalledTimes(2);
    expect(harness.capturedPrompts[1]).toContain("## REGENERATION REQUIRED");
    expect(harness.committed).toHaveLength(1);
    expect(harness.committed[0]?.shouldReply).toBe(true);
    expect(harness.committed[0]?.draftText).toContain("Short and mysterious");
  });

  it("8, 12, & 13. Both candidates rejected -> fails closed (0 drafts, 0 AUTO sends, 0 Review First approvals)", async () => {
    for (const autoSend of [false, true]) {
      const harness = makeHandlerHarness({
        history: [
          { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
        ],
        currentText: "Okay.",
        autoSend,
        responses: [
          makeReply("What have you been up to?"),
          makeReply("Anything interesting happening?")
        ]
      });

      const result = await harness.run();
      expect(result.outcome).toBe("COMPLETED");
      expect(harness.aiProvider.generateStructured).toHaveBeenCalledTimes(2);
      expect(harness.committed).toHaveLength(1);
      expect(harness.committed[0]).toMatchObject({
        shouldReply: false,
        draftText: null,
        analysisJson: {
          skipReason: "repetition_guard_rejected",
          conversationalMove: "NO_REPLY"
        }
      });
      expect(harness.outboxQueue.send).not.toHaveBeenCalled();
    }
  });

  it("9. Insufficient lease budget skips regeneration and fails closed", async () => {
    const harness = makeHandlerHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
      ],
      currentText: "Nothing.",
      remainingLeaseMs: 12_000, // after 10s safety margin -> 2000ms < 3000ms min budget ->Wait: initial check uses 13_000+, let's use 13_100 -> initial passes, regen fails if >100ms? Better: test 12_900? No, initial budget needs >=3000, so 13_500 -> initial passes, wait: 13_500 - 10_000 = 3_500, if first call takes 600ms, regenBudget = 2900 < 3000!
      responses: [
        makeReply("What have you been up to?"),
        makeReply("Should not be called")
      ]
    });

    // Simulate first AI call taking 600ms so remaining regen budget drops below 3000ms
    vi.mocked(harness.aiProvider.generateStructured).mockImplementationOnce(async (req) => {
      await new Promise((r) => setTimeout(r, 60));
      return req.schema.parse(makeReply("What have you been up to?"));
    });

    // Use 13_040ms so initial budget = 3040ms (>=3000ms), after 60ms regen budget = 2980ms (<3000ms)
    const tightHarness = makeHandlerHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
      ],
      currentText: "Nothing.",
      remainingLeaseMs: 13_040,
      responses: [makeReply("What have you been up to?")]
    });
    vi.mocked(tightHarness.aiProvider.generateStructured).mockImplementationOnce(async (req) => {
      await new Promise((r) => setTimeout(r, 80));
      return req.schema.parse(makeReply("What have you been up to?"));
    });

    const result = await tightHarness.run();
    expect(result.outcome).toBe("COMPLETED");
    expect(tightHarness.aiProvider.generateStructured).toHaveBeenCalledTimes(1);
    expect(tightHarness.committed[0]).toMatchObject({
      shouldReply: false,
      draftText: null,
      analysisJson: {
        skipReason: "repetition_guard_insufficient_budget"
      }
    });
  });

  it("10. Regeneration provider timeout propagates without committing a repetitive draft", async () => {
    const harness = makeHandlerHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
      ],
      currentText: "Nothing.",
      responses: [
        makeReply("What have you been up to?"),
        new AiProviderError("TIMEOUT", true, "Gemini timed out")
      ]
    });

    await expect(harness.run()).rejects.toThrow(AiProviderError);
    expect(harness.committed).toHaveLength(0);
    expect(harness.outboxQueue.send).not.toHaveBeenCalled();
  });

  it("11. Accounts for both initial and regeneration Gemini calls in rate limiter and fails closed when 2nd quota is exhausted", async () => {
    const twoAllowedHarness = makeHandlerHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
      ],
      currentText: "Nothing.",
      quotaResults: [
        { allowed: true, ownerCount: 1, contactCount: 1 },
        { allowed: true, ownerCount: 2, contactCount: 2 }
      ],
      responses: [
        makeReply("What have you been up to?"),
        makeReply("Alright, zero spoilers — what's one thing you'd actually rather be doing tonight?")
      ]
    });

    await twoAllowedHarness.run();
    expect(twoAllowedHarness.rateLimitRepo.consumeAiInferenceQuotaAtomically).toHaveBeenCalledTimes(2);
    expect(twoAllowedHarness.committed[0]?.shouldReply).toBe(true);

    const quotaExhaustedOnRegen = makeHandlerHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "BOT_AUTO", text: "What are you up to?", sentAt: new Date(1000) }
      ],
      currentText: "Nothing.",
      quotaResults: [
        { allowed: true, ownerCount: 20, contactCount: 20 },
        { allowed: false, scope: "contact", ownerCount: 20, contactCount: 20 }
      ],
      responses: [makeReply("What have you been up to?")]
    });

    await quotaExhaustedOnRegen.run();
    expect(quotaExhaustedOnRegen.rateLimitRepo.consumeAiInferenceQuotaAtomically).toHaveBeenCalledTimes(2);
    expect(quotaExhaustedOnRegen.aiProvider.generateStructured).toHaveBeenCalledTimes(1);
    expect(quotaExhaustedOnRegen.committed[0]).toMatchObject({
      shouldReply: false,
      draftText: null,
      analysisJson: {
        skipReason: "repetition_guard_rate_limited"
      }
    });
  });
});

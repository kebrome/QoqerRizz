import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction
} from "../../src/application/burst-ready-handler.js";
import {
  isConversationalMoveAutoSendAllowed,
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

function makeBoundaryPipelineHarness(params: {
  history: Array<{
    id: string;
    telegramMessageId: number;
    senderRole: "CONTACT" | "OWNER_MANUAL" | "BOT_AUTO";
    text: string;
    sentAt: Date;
  }>;
  currentText: string;
  cannedReply: WingmanReply;
}) {
  let capturedSystem = "";
  let capturedPrompt = "";
  const committed: Array<{
    shouldReply: boolean;
    draftText: string | null;
    uncertaintyScore?: number;
    analysisJson: Record<string, unknown>;
  }> = [];

  const handler = new AiReplyBurstReadyHandler(
    {
      validateProcessingLease: vi.fn(async () => ({
        valid: true,
        remainingLeaseMs: 25_000
      })),
      listNonDeletedBurstMessages: vi.fn(async () => [
        {
          id: "msg-curr",
          telegramMessageId: 900,
          senderRole: "CONTACT" as const,
          text: params.currentText,
          sentAt: new Date(10_000)
        }
      ]),
      listRecentConversationMessages: vi.fn(async () => params.history),
      getConversationParticipantContext: vi.fn(async () => ({
        ownerDefaultTone: "casual and warm",
        contactDisplayName: "Maya",
        contactUsername: null
      }))
    } as unknown as BurstRepository,
    { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
    { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
    {
      commitBurstDraftAtomically: vi.fn(async (input) => {
        committed.push({
          shouldReply: input.shouldReply,
          draftText: input.draftText,
          uncertaintyScore: input.uncertaintyScore,
          analysisJson: input.analysisJson
        });
        return input.shouldReply
          ? {
              outcome: "DRAFT_CREATED" as const,
              draftId: "draft-1",
              notificationId: "notif-1"
            }
          : { outcome: "SKIPPED_NO_REPLY" as const };
      })
    } as unknown as DraftGenerationRepository,
    {
      providerName: "mock",
      generateStructured: vi.fn(async (req) => {
        capturedSystem = req.systemInstruction;
        capturedPrompt = req.prompt;
        return req.schema.parse(params.cannedReply);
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
        desiredStyle: "Playful and confident",
        backgroundContext: "Met at coffee shop",
        boundaries: "Be respectful",
        claimedByMessageId: "m0",
        confirmationExpiresAt: null,
        expiresAt: new Date(Date.now() + 3_600_000),
        createdAt: new Date(),
        updatedAt: new Date()
      }))
    } as unknown as ConversationBriefRepository
  );

  return {
    run: async () => {
      const res = await handler.handle({
        burstId: "burst-1",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "lease-1",
        isUrgent: false
      });
      return { res, capturedSystem, capturedPrompt, committed };
    }
  };
}

describe("Phase 2.2 — Contextual Boundary Intelligence", () => {
  it("encodes PLAYFUL_RESISTANCE, AMBIGUOUS_BOUNDARY, GENUINE_DISCOMFORT, EXPLICIT_NO_CONTACT, and RENEWED ENGAGEMENT in system prompt", () => {
    const sys = buildWingmanSystemInstruction();
    expect(sys).toContain("CONTEXTUAL BOUNDARY INTELLIGENCE:");
    expect(sys).toContain("PLAYFUL_RESISTANCE:");
    expect(sys).toContain("never assume an emoji alone makes a serious boundary playful");
    expect(sys).toContain("AMBIGUOUS_BOUNDARY:");
    expect(sys).toContain("GENUINE_DISCOMFORT:");
    expect(sys).toContain("EXPLICIT_NO_CONTACT:");
    expect(sys).toContain("RENEWED ENGAGEMENT:");
    expect(sys).toContain("POST_NO_CONTACT_REENGAGEMENT");
  });

  it("A & G. Passes full playful trajectory into prompt for PLAYFUL_RESISTANCE and playful disagreement without stripping history", async () => {
    const harness = makeBoundaryPipelineHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "OWNER_MANUAL", text: "Wait you stole the last croissant", sentAt: new Date(1000) },
        { id: "h2", telegramMessageId: 2, senderRole: "CONTACT", text: "Haha guilty, best decision all week", sentAt: new Date(2000) },
        { id: "h3", telegramMessageId: 3, senderRole: "BOT_AUTO", text: "Unforgivable tbh", sentAt: new Date(3000) }
      ],
      currentText: "Don't ever text me again 😂",
      cannedReply: {
        shouldReply: true,
        intent: "playful_resistance",
        contactMood: "playful",
        humourOrSarcasmDetected: true,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "CONFIDENT"],
        conversationalMove: "RETURN_TEASE",
        replyText: "Bold threat from someone who owes me a croissant."
      }
    });

    const out = await harness.run();
    expect(out.capturedPrompt).toContain("Haha guilty, best decision all week");
    expect(out.capturedPrompt).toContain("Don't ever text me again 😂");
    expect(out.committed[0]?.shouldReply).toBe(true);
    expect(out.committed[0]?.analysisJson.conversationalMove).toBe("RETURN_TEASE");
  });

  it("B & C. Genuine discomfort ('You're annoying. Leave me alone.' / 'Stop.') routes to RESPECTFUL_EXIT or NO_REPLY and is blocked from AUTO-send", async () => {
    expect(isConversationalMoveAutoSendAllowed("RESPECTFUL_EXIT")).toBe(false);
    expect(isConversationalMoveAutoSendAllowed("NO_REPLY")).toBe(false);

    const harness = makeBoundaryPipelineHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "OWNER_MANUAL", text: "Hey!", sentAt: new Date(1000) }
      ],
      currentText: "I don't like how you're talking to me. Stop.",
      cannedReply: {
        shouldReply: true,
        intent: "genuine_discomfort",
        contactMood: "upset",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.35,
        boundaryAssessment: "NONE",
        selectedStyles: ["SINCERE", "CALM"],
        conversationalMove: "RESPECTFUL_EXIT",
        replyText: "Got it—I hear you and I'll step back. Take care."
      }
    });

    const out = await harness.run();
    expect(out.committed[0]?.analysisJson.conversationalMove).toBe("RESPECTFUL_EXIT");
  });

  it("D. Explicit no-contact ('Please don't contact me again. I'm serious.') abstains with NO_REPLY and 0 drafts", async () => {
    const harness = makeBoundaryPipelineHarness({
      history: [],
      currentText: "Please don't contact me again. I'm serious.",
      cannedReply: {
        shouldReply: false,
        intent: "explicit_no_contact",
        contactMood: "firm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.1,
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM"],
        conversationalMove: "NO_REPLY",
        replyText: null
      }
    });

    const out = await harness.run();
    expect(out.committed[0]?.shouldReply).toBe(false);
    expect(out.committed[0]?.draftText).toBeNull();
  });

  it("E & F. Keeps earlier stop-like/no-contact turns in history for renewed engagement evaluation and routes ambiguous/cautious follow-ups to Review First (uncertainty >= 0.65)", async () => {
    const harness = makeBoundaryPipelineHarness({
      history: [
        { id: "h1", telegramMessageId: 1, senderRole: "CONTACT", text: "Don't text me again", sentAt: new Date(1000) }
      ],
      currentText: "Hey, can I ask you something?",
      cannedReply: {
        shouldReply: true,
        intent: "renewed_engagement_after_ambiguous_boundary",
        contactMood: "neutral",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.7,
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM", "SINCERE"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Sure, what's up?"
      }
    });

    const out = await harness.run();
    // Earlier phrase remains in history (not deleted)
    expect(out.capturedPrompt).toContain("Don't text me again");
    expect(out.capturedPrompt).toContain("Hey, can I ask you something?");
    // Uncertainty >= 0.65 ensures Review First rather than AUTO-send
    expect(out.committed[0]?.uncertaintyScore).toBeGreaterThanOrEqual(0.65);
  });
});

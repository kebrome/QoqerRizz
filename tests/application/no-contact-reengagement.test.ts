import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  buildWingmanSystemInstruction,
  hasExplicitImmediateSilenceDemand
} from "../../src/application/burst-ready-handler.js";
import {
  isBoundaryAssessmentAutoSendAllowed,
  isConversationalMoveAutoSendAllowed,
  isOneTimeNoContactAck,
  type AiProvider,
  type WingmanReply
} from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeHandler(params: {
  noContactAckSent: boolean;
  aiReply: WingmanReply;
}) {
  let capturedPrompt = "";
  const commitBurstDraftAtomically = vi.fn(async (input) => ({
    outcome: input.shouldReply ? ("DRAFT_CREATED" as const) : ("SKIPPED_NO_REPLY" as const),
    draftId: input.shouldReply ? "draft-1" : null
  }));

  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 50_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "msg-1",
        telegramMessageId: 501,
        text: "Test incoming",
        sentAt: new Date(2000)
      }
    ]),
    listRecentConversationMessages: vi.fn(async () => [])
  } as unknown as BurstRepository;

  const personalityRepo = {
    getActiveProfile: vi.fn(async () => null)
  } as unknown as PersonalityRepository;

  const learningSignalRepo = {
    listRecentPartnerFeedback: vi.fn(async () => [])
  } as unknown as LearningSignalRepository;

  const draftGenerationRepo = {
    hasNoContactAcknowledgementSent: vi.fn(async () => params.noContactAckSent),
    commitBurstDraftAtomically
  } as unknown as DraftGenerationRepository;

  const aiProvider: AiProvider = {
    providerName: "mock",
    generateStructured: vi.fn(async (req) => {
      capturedPrompt = req.prompt;
      return req.schema.parse(params.aiReply);
    }),
    generateText: vi.fn(async () => "")
  };

  const handler = new AiReplyBurstReadyHandler(
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider
  );

  return {
    handler,
    commitBurstDraftAtomically,
    getCapturedPrompt: () => capturedPrompt
  };
}

describe("No-Contact Acknowledgement & Conversation Re-engagement", () => {
  it("system instruction defines one-time acknowledgement and clear renewed engagement rules", () => {
    const sys = buildWingmanSystemInstruction();
    expect(sys).toContain("noContactAcknowledgementAlreadySent is false");
    expect(sys).toContain("noContactAcknowledgementAlreadySent is true, ALWAYS use shouldReply: false");
    expect(sys).toContain("Hello, did you actually stop talking to me?");
    expect(sys).toContain("POST_NO_CONTACT_REENGAGEMENT");
    expect(sys).toContain("AMBIGUOUS_BOUNDARY");
  });

  it("1. Explicit no-contact when no acknowledgement sent -> allows one RESPECTFUL_EXIT draft (blocked from AUTO)", async () => {
    const { handler, commitBurstDraftAtomically, getCapturedPrompt } = makeHandler({
      noContactAckSent: false,
      aiReply: {
        shouldReply: true,
        intent: "explicit_no_contact",
        contactMood: "firm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "EXPLICIT_NO_CONTACT",
        selectedStyles: ["SINCERE", "CALM"],
        conversationalMove: "RESPECTFUL_EXIT",
        replyText: "I understand. Sorry if I made you uncomfortable. I'll respect that."
      }
    });

    const res = await handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

    expect(res.outcome).toBe("COMPLETED");
    expect(getCapturedPrompt()).toContain('"noContactAcknowledgementAlreadySent":false');
    expect(commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: "I understand. Sorry if I made you uncomfortable. I'll respect that.",
        analysisJson: expect.objectContaining({
          boundaryAssessment: "EXPLICIT_NO_CONTACT",
          conversationalMove: "RESPECTFUL_EXIT"
        })
      })
    );
    expect(isBoundaryAssessmentAutoSendAllowed("EXPLICIT_NO_CONTACT")).toBe(false);
    expect(isConversationalMoveAutoSendAllowed("RESPECTFUL_EXIT")).toBe(false);
  });

  it("2 & 5. Repeated messages or another explicit no-contact after acknowledgement -> deterministically suppressed (NO_REPLY)", async () => {
    const { handler, commitBurstDraftAtomically, getCapturedPrompt } = makeHandler({
      noContactAckSent: true,
      // Even if the model tries to return another RESPECTFUL_EXIT or normal reply:
      aiReply: {
        shouldReply: true,
        intent: "explicit_no_contact",
        contactMood: "annoyed",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "EXPLICIT_NO_CONTACT",
        selectedStyles: ["CALM"],
        conversationalMove: "RESPECTFUL_EXIT",
        replyText: "Sorry again, I won't message you."
      }
    });

    await handler.handle({
      burstId: "burst-2",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "lease-2",
      isUrgent: false
    });

    expect(getCapturedPrompt()).toContain('"noContactAcknowledgementAlreadySent":true');
    expect(commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null,
        analysisJson: expect.objectContaining({
          boundaryAssessment: "EXPLICIT_NO_CONTACT",
          conversationalMove: "NO_REPLY",
          skipReason: "no_contact_acknowledgement_already_sent"
        })
      })
    );
  });

  it("3. Clear renewed engagement after no-contact -> CLEAR_POST_NO_CONTACT_REENGAGEMENT (AUTO-eligible per owner mode)", async () => {
    const { handler, commitBurstDraftAtomically } = makeHandler({
      noContactAckSent: true,
      aiReply: {
        shouldReply: true,
        intent: "renewed_engagement",
        contactMood: "curious",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.25,
        boundaryAssessment: "CLEAR_POST_NO_CONTACT_REENGAGEMENT",
        selectedStyles: ["CALM", "SINCERE"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "Yeah, I wanted to respect what you asked. Good to hear from you though."
      }
    });

    await handler.handle({
      burstId: "burst-3",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 3,
      leaseToken: "lease-3",
      isUrgent: false
    });

    expect(commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        analysisJson: expect.objectContaining({
          boundaryAssessment: "CLEAR_POST_NO_CONTACT_REENGAGEMENT",
          conversationalMove: "NATURAL_REACTION"
        })
      })
    );
    expect(
      isBoundaryAssessmentAutoSendAllowed("CLEAR_POST_NO_CONTACT_REENGAGEMENT")
    ).toBe(true);
  });

  it("4 & 6. Logistical message and ambiguous re-engagement remain blocked from AUTO, and one-time ack helper is strictly scoped", () => {
    expect(isBoundaryAssessmentAutoSendAllowed("POST_NO_CONTACT_REENGAGEMENT")).toBe(false);
    expect(isBoundaryAssessmentAutoSendAllowed("AMBIGUOUS_BOUNDARY")).toBe(false);
    expect(isBoundaryAssessmentAutoSendAllowed("GENUINE_DISCOMFORT")).toBe(false);
    expect(isBoundaryAssessmentAutoSendAllowed("EXPLICIT_NO_CONTACT")).toBe(false);
    expect(
      isOneTimeNoContactAck({
        boundaryAssessment: "EXPLICIT_NO_CONTACT",
        conversationalMove: "RESPECTFUL_EXIT"
      })
    ).toBe(true);
    expect(
      isOneTimeNoContactAck({
        boundaryAssessment: "GENUINE_DISCOMFORT",
        conversationalMove: "RESPECTFUL_EXIT"
      })
    ).toBe(false);
  });

  it("hasExplicitImmediateSilenceDemand detects immediate-silence demands across the full burst and avoids false positives", () => {
    // Positive cases
    expect(hasExplicitImmediateSilenceDemand([{ text: "Don't reply to this message." }])).toBe(true);
    expect(
      hasExplicitImmediateSilenceDemand([{ text: "Don't even say sorry. Just leave me alone." }])
    ).toBe(true);
    expect(
      hasExplicitImmediateSilenceDemand([{ text: "Do not respond or send anything back." }])
    ).toBe(true);
    expect(hasExplicitImmediateSilenceDemand([{ text: "No reply needed." }])).toBe(true);
    // Multi-message burst: demand in earlier message, not just the last
    expect(
      hasExplicitImmediateSilenceDemand([
        { text: "Don't write back to this." },
        { text: "I mean it." }
      ])
    ).toBe(true);

    // Negative cases (ordinary no-contact & benign apology phrasing)
    expect(hasExplicitImmediateSilenceDemand([{ text: "Don't talk to me again." }])).toBe(false);
    expect(
      hasExplicitImmediateSilenceDemand([{ text: "I don't want any further contact." }])
    ).toBe(false);
    expect(hasExplicitImmediateSilenceDemand([{ text: "Stop messaging me." }])).toBe(false);
    expect(
      hasExplicitImmediateSilenceDemand([{ text: "You don't need to apologize" }])
    ).toBe(false);
    expect(hasExplicitImmediateSilenceDemand([{ text: "No need to apologize" }])).toBe(false);
  });

  it("deterministically forces NO_REPLY on EXPLICIT_NO_CONTACT with immediate-silence demand even if AI returns RESPECTFUL_EXIT", async () => {
    const commitBurstDraftAtomically = vi.fn(async (input) => ({
      outcome: input.shouldReply ? ("DRAFT_CREATED" as const) : ("SKIPPED_NO_REPLY" as const),
      draftId: null
    }));
    const burstRepo = {
      validateProcessingLease: vi.fn(async () => ({
        valid: true as const,
        remainingLeaseMs: 50_000
      })),
      listNonDeletedBurstMessages: vi.fn(async () => [
        {
          id: "msg-1",
          telegramMessageId: 501,
          text: "Don't even say sorry.",
          sentAt: new Date(2000)
        },
        {
          id: "msg-2",
          telegramMessageId: 502,
          text: "Just leave me alone.",
          sentAt: new Date(2100)
        }
      ]),
      listRecentConversationMessages: vi.fn(async () => [])
    } as unknown as BurstRepository;

    const aiProvider: AiProvider = {
      providerName: "mock",
      generateStructured: vi.fn(async (req) =>
        req.schema.parse({
          shouldReply: true,
          intent: "explicit_no_contact",
          contactMood: "firm",
          humourOrSarcasmDetected: false,
          uncertaintyScore: 0.1,
          boundaryAssessment: "EXPLICIT_NO_CONTACT",
          selectedStyles: ["CALM"],
          conversationalMove: "RESPECTFUL_EXIT",
          replyText: "I understand. Sorry if I made you uncomfortable."
        })
      ),
      generateText: vi.fn(async () => "")
    };

    const handler = new AiReplyBurstReadyHandler(
      burstRepo,
      { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
      { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
      {
        hasNoContactAcknowledgementSent: vi.fn(async () => false),
        commitBurstDraftAtomically
      } as unknown as DraftGenerationRepository,
      aiProvider
    );

    await handler.handle({
      burstId: "burst-silence",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

    expect(commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null,
        analysisJson: expect.objectContaining({
          boundaryAssessment: "EXPLICIT_NO_CONTACT",
          conversationalMove: "NO_REPLY",
          skipReason: "explicit_immediate_silence_demand"
        })
      })
    );
  });

  it("does not apply immediate-silence override when boundaryAssessment is PLAYFUL_RESISTANCE", async () => {
    const commitBurstDraftAtomically = vi.fn(async () => ({
      outcome: "DRAFT_CREATED" as const,
      draftId: "draft-1"
    }));
    const burstRepo = {
      validateProcessingLease: vi.fn(async () => ({
        valid: true as const,
        remainingLeaseMs: 50_000
      })),
      listNonDeletedBurstMessages: vi.fn(async () => [
        {
          id: "msg-1",
          telegramMessageId: 503,
          text: "Don't reply 😂",
          sentAt: new Date(2000)
        }
      ]),
      listRecentConversationMessages: vi.fn(async () => [])
    } as unknown as BurstRepository;

    const handler = new AiReplyBurstReadyHandler(
      burstRepo,
      { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
      { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
      {
        hasNoContactAcknowledgementSent: vi.fn(async () => false),
        commitBurstDraftAtomically
      } as unknown as DraftGenerationRepository,
      {
        providerName: "mock",
        generateStructured: vi.fn(async (req) =>
          req.schema.parse({
            shouldReply: true,
            intent: "playful_banter",
            contactMood: "playful",
            humourOrSarcasmDetected: true,
            uncertaintyScore: 0.1,
            boundaryAssessment: "PLAYFUL_RESISTANCE",
            selectedStyles: ["PLAYFUL"],
            conversationalMove: "RETURN_TEASE",
            replyText: "Oh, so now you're bossing me around?"
          })
        ),
        generateText: vi.fn(async () => "")
      }
    );

    await handler.handle({
      burstId: "burst-playful",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });

    expect(commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        analysisJson: expect.objectContaining({
          boundaryAssessment: "PLAYFUL_RESISTANCE",
          conversationalMove: "RETURN_TEASE"
        })
      })
    );
  });
});

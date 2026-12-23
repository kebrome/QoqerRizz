import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  InferenceBudgetExhaustedError
} from "../../src/application/burst-ready-handler.js";
import { AiProviderError } from "../../src/ports/ai-provider.js";
import type { AiProvider } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeMocks() {
  const burstRepo: BurstRepository = {
    claimForProcessing: vi.fn(),
    getAuthoritativeBurstState: vi.fn(),
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 50_000
    })),
    completeBurstProcessingAtomically: vi.fn(),
    releaseProcessingOnFailure: vi.fn(),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "msg-burst-1",
        telegramMessageId: 701,
        text: "hey stranger, still alive?",
        sentAt: new Date(1_700_000_000_000)
      }
    ]),
    listRecentConversationMessages: vi.fn(async () =>
      Array.from({ length: 30 }, (_, idx) => ({
        id: `hist-${idx}`,
        telegramMessageId: 600 + idx,
        senderRole: idx % 2 === 0 ? ("CONTACT" as const) : ("OWNER_MANUAL" as const),
        text: `message ${idx}`,
        sentAt: new Date(1_700_000_000_000 + idx * 1000)
      }))
    ),
    findOverdueBursts: vi.fn(async () => []),
    recoverExpiredProcessingBursts: vi.fn(async () => [])
  };

  const personalityRepo: PersonalityRepository = {
    getActiveProfile: vi.fn(async () => ({
      id: "prof-1",
      ownerId: "owner-1",
      version: 2,
      isActive: true,
      toneTraitsJson: { humor: "dry", energy: "chill" },
      boundariesJson: ["no double texting"],
      knownFactsJson: ["lives in Seattle"],
      styleExamplesJson: ["wait actually that's hilarious"],
      sourceSummary: "Playful and understated.",
      createdAt: new Date(1000)
    })),
    getProfileVersion: vi.fn(),
    saveOwnerProfileAtomically: vi.fn()
  };

  const learningSignalRepo: LearningSignalRepository = {
    recordFeedbackTx: vi.fn(),
    recordFeedbackAtomically: vi.fn(),
    listRecentPartnerFeedback: vi.fn(async () =>
      Array.from({ length: 8 }, (_, idx) => ({
        id: `sig-${idx}`,
        ownerId: "owner-1",
        contactId: "contact-1",
        scope: "CONTACT_ADAPTATION" as const,
        signalType: "DRAFT_EDITED" as const,
        idempotencyKey: `key-${idx}`,
        payloadJson: { originalDraft: "hey", editedText: `yo ${idx}` },
        processedAt: null,
        createdAt: new Date(1000 + idx)
      }))
    )
  };

  const draftGenerationRepo: DraftGenerationRepository = {
    commitBurstDraftAtomically: vi.fn(async (input) =>
      input.shouldReply
        ? {
            outcome: "DRAFT_CREATED" as const,
            draftId: "draft-1",
            notificationId: "notif-1"
          }
        : {
            outcome: "SKIPPED_NO_REPLY" as const
          }
    ),
    approveDraftAtomically: vi.fn(),
    editAndApproveDraftAtomically: vi.fn(),
    rejectDraftAtomically: vi.fn()
  };

  const generateStructured = vi.fn(async (_req: unknown) => ({
    shouldReply: true,
    intent: "playful_banter",
    contactMood: "teasing",
    humourOrSarcasmDetected: true,
    uncertaintyScore: 0.15,
    replyRationale: "Matches her teasing energy lightly.",
    replyText: "barely, coffee is doing the heavy lifting today"
  }));

  const aiProvider: AiProvider = {
    providerName: "mock",
    generateText: vi.fn(),
    generateStructured:
      generateStructured as unknown as AiProvider["generateStructured"]
  };

  return {
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider,
    generateStructured
  };
}

const baseContext = {
  burstId: "burst-1",
  ownerId: "owner-1",
  businessConnectionId: "conn-1",
  contactId: "contact-1",
  expectedGeneration: 1,
  leaseToken: "lease-1",
  isUrgent: false
};

describe("AiReplyBurstReadyHandler (Milestone 3A)", () => {
  it("runs one structured AI call with <=25 history, <=5 partner signals, untrusted delimiter, and no reasoning field", async () => {
    const mocks = makeMocks();
    const handler = new AiReplyBurstReadyHandler(
      mocks.burstRepo,
      mocks.personalityRepo,
      mocks.learningSignalRepo,
      mocks.draftGenerationRepo,
      mocks.aiProvider
    );

    const result = await handler.handle(baseContext);

    expect(result).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-1",
      notificationId: "notif-1"
    });
    expect(mocks.generateStructured).toHaveBeenCalledTimes(1);

    const aiCall = mocks.generateStructured.mock.calls[0]?.[0] as
      | {
          systemInstruction?: string;
          prompt: string;
          schema: { shape?: Record<string, unknown> };
        }
      | undefined;
    expect(aiCall).toBeDefined();
    expect(aiCall?.systemInstruction).toContain("QoqerRizz");
    expect(aiCall?.prompt).toContain("dry");
    expect(aiCall?.prompt).toContain("<untrusted_partner_messages>");
    expect(aiCall?.prompt).toContain("</untrusted_partner_messages>");

    // <= 25 recent history messages (burstRepo.listRecentConversationMessages is called with limit: 25)
    expect(mocks.burstRepo.listRecentConversationMessages).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 25 })
    );
    expect(mocks.learningSignalRepo.listRecentPartnerFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5 })
    );

    // No reasoning field in output schema
    let cursor: unknown = aiCall?.schema;
    while (
      cursor &&
      typeof cursor === "object" &&
      "_def" in cursor &&
      (cursor as { _def?: { schema?: unknown } })._def?.schema
    ) {
      cursor = (cursor as { _def: { schema: unknown } })._def.schema;
    }
    const schemaShape =
      (cursor as { shape?: Record<string, unknown> } | undefined)?.shape ?? {};
    expect("reasoning" in schemaShape).toBe(false);
    expect("replyRationale" in schemaShape).toBe(true);

    expect(mocks.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: true,
        draftText: "barely, coffee is doing the heavy lifting today",
        triggerMessageIds: ["msg-burst-1"],
        replyToTelegramMsgId: 701
      })
    );
  });

  it("skips draft creation when AI returns shouldReply: false", async () => {
    const mocks = makeMocks();
    mocks.generateStructured.mockResolvedValueOnce({
      shouldReply: false,
      intent: "conversation_ended",
      contactMood: "neutral",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.1,
      replyRationale: "Natural sign-off.",
      replyText: null as unknown as string
    });

    const handler = new AiReplyBurstReadyHandler(
      mocks.burstRepo,
      mocks.personalityRepo,
      mocks.learningSignalRepo,
      mocks.draftGenerationRepo,
      mocks.aiProvider
    );

    const result = await handler.handle(baseContext);

    expect(result).toEqual({ outcome: "COMPLETED", messageCount: 1 });
    expect(mocks.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        shouldReply: false,
        draftText: null
      })
    );
  });

  it("throws and creates zero drafts when AiProvider returns invalid output", async () => {
    const mocks = makeMocks();
    mocks.generateStructured.mockRejectedValueOnce(
      new AiProviderError("INVALID_OUTPUT", false, "Malformed structured JSON")
    );

    const handler = new AiReplyBurstReadyHandler(
      mocks.burstRepo,
      mocks.personalityRepo,
      mocks.learningSignalRepo,
      mocks.draftGenerationRepo,
      mocks.aiProvider
    );

    await expect(handler.handle(baseContext)).rejects.toThrow(AiProviderError);
    expect(mocks.draftGenerationRepo.commitBurstDraftAtomically).not.toHaveBeenCalled();
  });

  it("throws InferenceBudgetExhaustedError before calling AiProvider when remainingLeaseMs <= 13000", async () => {
    const mocks = makeMocks();
    vi.mocked(mocks.burstRepo.validateProcessingLease).mockResolvedValueOnce({
      valid: true,
      remainingLeaseMs: 12_500
    });

    const handler = new AiReplyBurstReadyHandler(
      mocks.burstRepo,
      mocks.personalityRepo,
      mocks.learningSignalRepo,
      mocks.draftGenerationRepo,
      mocks.aiProvider
    );

    await expect(handler.handle(baseContext)).rejects.toThrow(InferenceBudgetExhaustedError);
    expect(mocks.generateStructured).not.toHaveBeenCalled();
    expect(mocks.draftGenerationRepo.commitBurstDraftAtomically).not.toHaveBeenCalled();
  });

  it("discards AI output and returns SUPERSEDED when post-inference lease validation fails", async () => {
    const mocks = makeMocks();
    vi.mocked(mocks.burstRepo.validateProcessingLease)
      .mockResolvedValueOnce({ valid: true, remainingLeaseMs: 50_000 })
      .mockResolvedValueOnce({ valid: false });

    const handler = new AiReplyBurstReadyHandler(
      mocks.burstRepo,
      mocks.personalityRepo,
      mocks.learningSignalRepo,
      mocks.draftGenerationRepo,
      mocks.aiProvider
    );

    const result = await handler.handle(baseContext);

    expect(result).toEqual({ outcome: "SUPERSEDED", messageCount: 0 });
    expect(mocks.generateStructured).toHaveBeenCalledTimes(1);
    expect(mocks.draftGenerationRepo.commitBurstDraftAtomically).not.toHaveBeenCalled();
  });

  it("excludes current burst from history, distinguishes OWNER_MANUAL/BOT_AUTO/CONTACT, labels non-text turns, and passes defaultTone & contactLabel", async () => {
    const mocks = makeMocks();
    const now = Date.now();
    vi.mocked(mocks.personalityRepo.getActiveProfile).mockResolvedValueOnce(null);
    mocks.burstRepo.getConversationParticipantContext = vi.fn(async () => ({
      ownerDefaultTone: "casual and warm",
      contactDisplayName: "Sarah",
      contactUsername: "sarah_k"
    }));
    vi.mocked(mocks.burstRepo.listNonDeletedBurstMessages).mockResolvedValueOnce([
      {
        id: "burst-msg-1",
        telegramMessageId: 500,
        text: "Are you free tonight?",
        sentAt: new Date(now - 5_000)
      }
    ]);
    vi.mocked(mocks.burstRepo.listRecentConversationMessages).mockResolvedValueOnce([
      {
        id: "hist-1",
        telegramMessageId: 497,
        senderRole: "OWNER_MANUAL",
        text: "Hey Sarah!",
        sentAt: new Date(now - 10 * 60_000)
      },
      {
        id: "hist-2",
        telegramMessageId: 498,
        senderRole: "CONTACT",
        text: null,
        sentAt: new Date(now - 5 * 60_000)
      },
      {
        id: "hist-3",
        telegramMessageId: 499,
        senderRole: "BOT_AUTO",
        text: "Haha love that sticker",
        sentAt: new Date(now - 2 * 60_000)
      },
      {
        id: "burst-msg-1",
        telegramMessageId: 500,
        senderRole: "CONTACT",
        text: "Are you free tonight?",
        sentAt: new Date(now - 5_000)
      }
    ]);

    const handler = new AiReplyBurstReadyHandler(
      mocks.burstRepo,
      mocks.personalityRepo,
      mocks.learningSignalRepo,
      mocks.draftGenerationRepo,
      mocks.aiProvider
    );

    await handler.handle(baseContext);

    const req = mocks.generateStructured.mock.calls[0]?.[0] as { prompt: string };
    const prompt = req.prompt;

    const historySection = prompt.split("## PREVIOUS CONVERSATION HISTORY (OLDEST TO NEWEST)\n")[1]!.split("\n\n## CURRENT INCOMING MESSAGE(S) TO REPLY TO")[0]!;
    const currentSection = prompt.split("## CURRENT INCOMING MESSAGE(S) TO REPLY TO\n")[1]!;

    expect(historySection).toContain("OWNER_MANUAL: Hey Sarah!");
    expect(historySection).toContain("CONTACT: [media/sticker message]");
    expect(historySection).toContain("BOT_AUTO: Haha love that sticker");
    expect(historySection).not.toContain("Are you free tonight?");
    expect(historySection).not.toContain("null");
    expect(currentSection).toContain("CONTACT: Are you free tonight?");
    expect(prompt).toContain('"defaultTone":"casual and warm"');
    expect(prompt).toContain('"contactLabel":"Sarah"');
  });
});

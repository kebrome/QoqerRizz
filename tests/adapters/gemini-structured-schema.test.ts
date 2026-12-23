import { describe, expect, it, vi } from "vitest";
import { GeminiAiProvider } from "../../src/adapters/gemini-ai-provider.js";
import {
  AiReplyBurstReadyHandler,
  WINGMAN_REPLY_GEMINI_SCHEMA
} from "../../src/application/burst-ready-handler.js";
import { AiProviderError, wingmanReplySchema } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function makeHandlerDeps(aiProvider: GeminiAiProvider) {
  const burstRepo = {
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 50_000
    })),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "msg-1",
        telegramMessageId: 101,
        text: "hey what are you up to?",
        sentAt: new Date(1_700_000_000_000)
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
    commitBurstDraftAtomically: vi.fn(async () => ({
      outcome: "DRAFT_CREATED" as const,
      draftId: "draft-1",
      notificationId: "notif-1"
    }))
  } as unknown as DraftGenerationRepository;

  return {
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    handler: new AiReplyBurstReadyHandler(
      burstRepo,
      personalityRepo,
      learningSignalRepo,
      draftGenerationRepo,
      aiProvider
    )
  };
}

const baseCtx = {
  burstId: "burst-1",
  ownerId: "owner-1",
  businessConnectionId: "conn-1",
  contactId: "contact-1",
  expectedGeneration: 1,
  leaseToken: "lease-1",
  isUrgent: false
};

describe("Gemini structured output & WINGMAN_REPLY_GEMINI_SCHEMA", () => {
  it("sends generationConfig.responseSchema and field instructions, and accepts valid structured output", async () => {
    let capturedBody: Record<string, unknown> = {};
    const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      shouldReply: true,
                      intent: "casual_checkin",
                      contactMood: "friendly",
                      humourOrSarcasmDetected: false,
                      uncertaintyScore: 0.2,
                      boundaryAssessment: "NONE",
                      selectedStyles: ["PLAYFUL"],
                      conversationalMove: "NATURAL_REACTION",
                      replyRationale: "Matches casual tone.",
                      replyText: "just wrapping up some work, how's your day going?"
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const provider = new GeminiAiProvider({ apiKey: "test-key", fetchFn });
    const deps = makeHandlerDeps(provider);

    const res = await deps.handler.handle(baseCtx);

    expect(res).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-1",
      notificationId: "notif-1"
    });
    expect(Object.keys(capturedBody).length).toBeGreaterThan(0);
    const genConfig = capturedBody["generationConfig"] as Record<string, unknown>;
    expect(genConfig["responseMimeType"]).toBe("application/json");
    expect(genConfig["responseSchema"]).toEqual(WINGMAN_REPLY_GEMINI_SCHEMA);

    const sysText = (
      capturedBody["systemInstruction"] as { parts: Array<{ text: string }> }
    ).parts[0]?.text;
    expect(sysText).toContain("shouldReply");
    expect(sysText).toContain("uncertaintyScore");
    expect(sysText).toContain("replyText");
    expect(sysText).toContain("no internal reasoning");

    expect(deps.draftGenerationRepo.commitBurstDraftAtomically).toHaveBeenCalledTimes(1);
  });

  it("rejects schema-invalid output (e.g. shouldReply=true with replyText=null) and creates 0 drafts", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      shouldReply: true,
                      intent: "casual",
                      contactMood: "friendly",
                      humourOrSarcasmDetected: false,
                      uncertaintyScore: 0.2,
                      boundaryAssessment: "NONE",
                      selectedStyles: ["PLAYFUL"],
                      conversationalMove: "NATURAL_REACTION",
                      replyText: null
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const provider = new GeminiAiProvider({ apiKey: "test-key", fetchFn });
    const deps = makeHandlerDeps(provider);

    await expect(deps.handler.handle(baseCtx)).rejects.toThrow(AiProviderError);
    expect(deps.draftGenerationRepo.commitBurstDraftAtomically).not.toHaveBeenCalled();
  });

  it("rejects malformed non-JSON output safely without creating drafts", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "{not valid json" }] } }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const provider = new GeminiAiProvider({ apiKey: "test-key", fetchFn });
    const deps = makeHandlerDeps(provider);

    await expect(deps.handler.handle(baseCtx)).rejects.toThrow(AiProviderError);
    expect(deps.draftGenerationRepo.commitBurstDraftAtomically).not.toHaveBeenCalled();
  });

  it("propagates provider 400/500 errors without creating drafts", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "Bad request" } }), {
        status: 400
      })
    ) as unknown as typeof fetch;

    const provider = new GeminiAiProvider({
      apiKey: "test-key",
      maxRetries: 0,
      fetchFn
    });
    const deps = makeHandlerDeps(provider);

    await expect(deps.handler.handle(baseCtx)).rejects.toThrow(AiProviderError);
    expect(deps.draftGenerationRepo.commitBurstDraftAtomically).not.toHaveBeenCalled();

    // Direct Zod check: shouldReply=false with null replyText is valid
    expect(
      wingmanReplySchema.safeParse({
        shouldReply: false,
        intent: "ack",
        contactMood: "neutral",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.1,
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM"],
        conversationalMove: "NO_REPLY",
        replyText: null
      }).success
    ).toBe(true);
  });
});

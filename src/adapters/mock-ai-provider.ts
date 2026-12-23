import {
  AiProviderError,
  type AiGenerateStructuredRequest,
  type AiGenerateTextRequest,
  type AiProvider
} from "../ports/ai-provider.js";

export interface MockAiProviderHandlers {
  onStructured?: <T>(request: AiGenerateStructuredRequest<T>) => Promise<T> | T;
  onText?: (request: AiGenerateTextRequest) => Promise<string> | string;
}

export class MockAiProvider implements AiProvider {
  readonly providerName = "mock";

  constructor(private readonly handlers: MockAiProviderHandlers = {}) {}

  async generateStructured<T>(
    request: AiGenerateStructuredRequest<T>
  ): Promise<T> {
    if (request.signal?.aborted) {
      throw new AiProviderError("TIMEOUT", true, "MockAiProvider aborted");
    }

    if (this.handlers.onStructured) {
      const result = await this.handlers.onStructured(request);
      return request.schema.parse(result);
    }

    // Default deterministic synthetic responses compatible with ConversationAnalysis or DraftEvaluation
    const analysisCandidate = {
      intent: "general_inquiry",
      contactMood: "neutral",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.2,
      shouldReply: true,
      recommendedStrategy: "friendly_direct_reply",
      requiresOwnerApproval: false,
      reasoning: "Mock deterministic analysis"
    };
    const analysisParsed = request.schema.safeParse(analysisCandidate);
    if (analysisParsed.success) {
      return analysisParsed.data;
    }

    const evalCandidate = {
      passed: true,
      factualRiskDetected: false,
      boundaryViolationDetected: false,
      styleAlignmentScore: 0.9,
      issues: []
    };
    const evalParsed = request.schema.safeParse(evalCandidate);
    if (evalParsed.success) {
      return evalParsed.data;
    }

    throw new AiProviderError(
      "INVALID_OUTPUT",
      false,
      "MockAiProvider has no default handler for this schema"
    );
  }

  async generateText(request: AiGenerateTextRequest): Promise<string> {
    if (request.signal?.aborted) {
      throw new AiProviderError("TIMEOUT", true, "MockAiProvider aborted");
    }

    if (this.handlers.onText) {
      return this.handlers.onText(request);
    }

    return "Thanks for reaching out! I'll check on that and get back to you shortly.";
  }
}

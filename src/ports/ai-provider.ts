import { z } from "zod";

export const conversationAnalysisSchema = z.object({
  intent: z.string().min(1),
  contactMood: z.string().min(1),
  humourOrSarcasmDetected: z.boolean(),
  uncertaintyScore: z.number().min(0).max(1),
  shouldReply: z.boolean(),
  recommendedStrategy: z.string().min(1),
  requiresOwnerApproval: z.boolean(),
  reasoning: z.string().min(1)
});

export type ConversationAnalysis = z.infer<typeof conversationAnalysisSchema>;

export const draftEvaluationSchema = z.object({
  passed: z.boolean(),
  factualRiskDetected: z.boolean(),
  boundaryViolationDetected: z.boolean(),
  styleAlignmentScore: z.number().min(0).max(1),
  issues: z.array(z.string())
});

export type DraftEvaluation = z.infer<typeof draftEvaluationSchema>;

export interface AiGenerateStructuredRequest<T> {
  systemInstruction: string;
  prompt: string;
  schema: z.ZodType<T>;
  temperature?: number;
}

/**
 * Interchangeable AI provider abstraction.
 * Implementations (e.g., Gemini free-tier for synthetic dev, paid/zero-retention for prod)
 * must be injected at the composition root.
 */
export interface AiProvider {
  readonly providerName: string;
  generateStructured<T>(request: AiGenerateStructuredRequest<T>): Promise<T>;
  generateText(request: {
    systemInstruction: string;
    prompt: string;
    temperature?: number;
  }): Promise<string>;
}

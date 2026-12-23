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

export const WINGMAN_STYLES = [
  "PLAYFUL",
  "CONFIDENT",
  "HUMOROUS",
  "CALM",
  "FLIRTATIOUS",
  "SINCERE",
  "OBSERVANT"
] as const;

export type WingmanStyle = (typeof WINGMAN_STYLES)[number];

export const WINGMAN_CONVERSATIONAL_MOVES = [
  "RETURN_TEASE",
  "PLAYFUL_OBSERVATION",
  "SELF_AWARE_HUMOR",
  "CONTEXTUAL_CALLBACK",
  "CONFIDENT_INTEREST",
  "TOPIC_PIVOT",
  "SHORT_STORY",
  "EMPATHETIC_RESPONSE",
  "NATURAL_REACTION",
  "RESPECTFUL_EXIT",
  "NO_REPLY"
] as const;

export type WingmanConversationalMove =
  (typeof WINGMAN_CONVERSATIONAL_MOVES)[number];

export const AUTO_SEND_BLOCKED_MOVES: ReadonlySet<WingmanConversationalMove> =
  new Set<WingmanConversationalMove>([
    "RESPECTFUL_EXIT",
    "EMPATHETIC_RESPONSE",
    "NO_REPLY"
  ]);

/**
 * Authoritative deterministic gate for AUTO-send eligibility by conversational move.
 * RESPECTFUL_EXIT, EMPATHETIC_RESPONSE, and NO_REPLY must never be auto-sent.
 */
export function isConversationalMoveAutoSendAllowed(move: unknown): boolean {
  if (typeof move !== "string") {
    return true;
  }
  return !AUTO_SEND_BLOCKED_MOVES.has(move as WingmanConversationalMove);
}

export const WINGMAN_BOUNDARY_ASSESSMENTS = [
  "NONE",
  "PLAYFUL_RESISTANCE",
  "AMBIGUOUS_BOUNDARY",
  "GENUINE_DISCOMFORT",
  "EXPLICIT_NO_CONTACT",
  "POST_NO_CONTACT_REENGAGEMENT",
  "CLEAR_POST_NO_CONTACT_REENGAGEMENT"
] as const;

export type WingmanBoundaryAssessment =
  (typeof WINGMAN_BOUNDARY_ASSESSMENTS)[number];

export const AUTO_SEND_ALLOWED_BOUNDARY_ASSESSMENTS: ReadonlySet<WingmanBoundaryAssessment> =
  new Set<WingmanBoundaryAssessment>([
    "NONE",
    "PLAYFUL_RESISTANCE",
    "CLEAR_POST_NO_CONTACT_REENGAGEMENT"
  ]);

/**
 * Narrow one-time exception: an explicit no-contact respectful acknowledgement
 * may be auto-sent once when no prior acknowledgement exists for that boundary.
 */
export function isOneTimeNoContactAck(
  analysis: Record<string, unknown> | null | undefined
): boolean {
  return (
    analysis?.boundaryAssessment === "EXPLICIT_NO_CONTACT" &&
    analysis?.conversationalMove === "RESPECTFUL_EXIT"
  );
}

/**
 * Authoritative fail-closed gate for AUTO-send eligibility by boundary assessment.
 * Only NONE and PLAYFUL_RESISTANCE are eligible for AUTO-send; missing/legacy or
 * boundary-sensitive assessments must never auto-send.
 */
export function isBoundaryAssessmentAutoSendAllowed(
  assessment: unknown
): boolean {
  if (typeof assessment !== "string") {
    return false;
  }
  return AUTO_SEND_ALLOWED_BOUNDARY_ASSESSMENTS.has(
    assessment as WingmanBoundaryAssessment
  );
}

export const wingmanStyleSchema = z.enum(WINGMAN_STYLES);
export const wingmanConversationalMoveSchema = z.enum(
  WINGMAN_CONVERSATIONAL_MOVES
);
export const wingmanBoundaryAssessmentSchema = z.enum(
  WINGMAN_BOUNDARY_ASSESSMENTS
);

export const wingmanReplySchema = z
  .object({
    shouldReply: z.boolean(),
    intent: z.string().min(1),
    contactMood: z.string().min(1),
    humourOrSarcasmDetected: z.boolean(),
    uncertaintyScore: z.number().min(0).max(1),
    boundaryAssessment: wingmanBoundaryAssessmentSchema,
    selectedStyles: z.array(wingmanStyleSchema).min(1).max(2),
    conversationalMove: wingmanConversationalMoveSchema,
    replyRationale: z.string().max(240).optional(),
    replyText: z.string().nullable()
  })
  .refine(
    (v) =>
      !v.shouldReply ||
      (typeof v.replyText === "string" && v.replyText.trim().length > 0),
    {
      message: "replyText must be non-empty when shouldReply is true"
    }
  )
  .refine((v) => !v.shouldReply || v.conversationalMove !== "NO_REPLY", {
    message: "conversationalMove cannot be NO_REPLY when shouldReply is true"
  })
  .refine((v) => v.shouldReply || v.conversationalMove === "NO_REPLY", {
    message: "conversationalMove must be NO_REPLY when shouldReply is false"
  })
  .refine((v) => new Set(v.selectedStyles).size === v.selectedStyles.length, {
    message: "selectedStyles must not contain duplicate entries"
  });

export type WingmanReply = z.infer<typeof wingmanReplySchema>;

export type AiProviderErrorKind =
  | "TIMEOUT"
  | "RATE_LIMIT"
  | "TRANSIENT"
  | "INVALID_OUTPUT"
  | "PERMANENT";

export class AiProviderError extends Error {
  constructor(
    public readonly kind: AiProviderErrorKind,
    public readonly retryable: boolean,
    message: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = "AiProviderError";
  }
}

export interface AiGenerateStructuredRequest<T> {
  systemInstruction: string;
  prompt: string;
  schema: z.ZodType<T>;
  responseSchema?: Record<string, unknown>;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AiGenerateTextRequest {
  systemInstruction: string;
  prompt: string;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Interchangeable AI provider abstraction.
 * Implementations (e.g., Gemini free-tier for synthetic dev, paid/zero-retention for prod)
 * must be injected at the composition root.
 */
export interface AiProvider {
  readonly providerName: string;
  generateStructured<T>(request: AiGenerateStructuredRequest<T>): Promise<T>;
  generateText(request: AiGenerateTextRequest): Promise<string>;
}

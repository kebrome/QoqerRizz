import type { SenderRole } from "../domain/types.js";

export type ConversationalIntentBucket =
  | "GENERIC_ACTIVITY_CHECKIN"
  | "GENERIC_WELLBEING_CHECKIN"
  | "GENERIC_WHATS_UP"
  | "OTHER";

export type RepetitionRejectionReason =
  | "repeated_generic_activity_checkin"
  | "repeated_generic_wellbeing_checkin"
  | "repeated_question_similarity"
  | "prohibited_generic_checkin_boundary";

export interface RepetitionGuardInput {
  candidateReply: string;
  recentOutgoingMessages: ReadonlyArray<{
    senderRole: SenderRole;
    text: string | null;
    sentAt: Date;
  }>;
  currentIncomingMessages: ReadonlyArray<string>;
  briefBoundaries?: string | null;
}

export interface RepetitionGuardResult {
  rejected: boolean;
  reason?: RepetitionRejectionReason;
  matchedPrevious?: string;
  correctionHint?: string;
}

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "am",
  "was",
  "were",
  "be",
  "been",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "and",
  "or",
  "but",
  "so",
  "just",
  "really",
  "very",
  "then",
  "now",
  "right",
  "you",
  "u",
  "your",
  "ur",
  "i",
  "me",
  "my",
  "it",
  "its",
  "that",
  "this"
]);

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function contentTokens(text: string): string[] {
  return normalizeText(text)
    .replace(/\?/g, "")
    .split(" ")
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

function jaccardSimilarity(a: string[], b: string[]): { score: number; shared: number } {
  if (a.length === 0 || b.length === 0) return { score: 0, shared: 0 };
  const setA = new Set(a);
  const setB = new Set(b);
  let shared = 0;
  for (const item of setA) {
    if (setB.has(item)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  return { score: union === 0 ? 0 : shared / union, shared };
}

export function classifyConversationalIntent(text: string): ConversationalIntentBucket {
  const norm = normalizeText(text);

  if (
    /\b(what are (you|u) up to|what (have )?(you|u) been up to|whatcha up to|what (are )?(you|u) doing|whatcha doing|wyd|anything interesting|anything fun|got any plans|up to anything)\b/.test(
      norm
    )
  ) {
    return "GENERIC_ACTIVITY_CHECKIN";
  }

  if (
    /\b(how are (you|u)|how r u|how (have )?(you|u) been|how s it going|how is it going|how s (your|ur) day|how is (your|ur) day|how s (your|ur) night|you good|u good|all good)\b/.test(
      norm
    )
  ) {
    return "GENERIC_WELLBEING_CHECKIN";
  }

  if (/^(hey+|hi+|yo+|hello+)?\s*(whats up|what s up|wassup|sup)\b/.test(norm)) {
    return "GENERIC_WHATS_UP";
  }

  return "OTHER";
}

function isDryOrLowInfoIncoming(messages: ReadonlyArray<string>): boolean {
  const combined = normalizeText(messages.join(" "));
  if (!combined) return true;
  if (
    /^(ok|okay|k|kk|good|fine|great|cool|chill|nothing|nothin|nm|not much|same|same old|idk|maybe|yes|yeah|yep|no|nah|haha|lol|hey|hi|hello)[?!.]*$/.test(
      combined
    )
  ) {
    return true;
  }
  // Very short <= 2 word non-question messages without a specific topic hook
  const words = combined.replace(/\?/g, "").split(" ").filter(Boolean);
  return words.length <= 2 && !combined.includes("?");
}

function incomingInvitesClarificationOrCheckin(messages: ReadonlyArray<string>): boolean {
  const combined = normalizeText(messages.join(" "));
  return /\b(guess what|ask me|never guess|what happened|wanna know|want to know|what\?|huh\?|say that again|didn t catch|didnt catch)\b/.test(
    combined
  );
}

function briefProhibitsGenericCheckins(boundaries?: string | null): boolean {
  if (!boundaries) return false;
  const norm = normalizeText(boundaries);
  return /\b(whats up|what s up|how have u been|how have you been|how are you|what are you up to|generic|small talk|ai ish)\b/.test(
    norm
  );
}

export function evaluateCandidateRepetition(
  input: RepetitionGuardInput
): RepetitionGuardResult {
  const candidate = input.candidateReply.trim();
  if (!candidate) {
    return { rejected: false };
  }

  const candidateIntent = classifyConversationalIntent(candidate);

  // 1. Explicit negative boundary check for generic check-ins
  if (
    candidateIntent !== "OTHER" &&
    briefProhibitsGenericCheckins(input.briefBoundaries)
  ) {
    return {
      rejected: true,
      reason: "prohibited_generic_checkin_boundary",
      correctionHint:
        `Your previous candidate ("${candidate}") used a generic check-in prohibited by the owner's boundaries. ` +
        `Write a natural, confident reply with a playful observation, light tease, or specific hook — zero generic check-in questions.`
    };
  }

  const recentOutgoing = input.recentOutgoingMessages
    .filter(
      (m) =>
        (m.senderRole === "OWNER_MANUAL" || m.senderRole === "BOT_AUTO") &&
        typeof m.text === "string" &&
        m.text.trim().length > 0
    )
    .slice(-6);

  if (recentOutgoing.length === 0) {
    return { rejected: false };
  }

  const dryIncoming = isDryOrLowInfoIncoming(input.currentIncomingMessages);
  const invitedCheckin = incomingInvitesClarificationOrCheckin(
    input.currentIncomingMessages
  );

  // 2. Semantic intent repetition for generic check-ins when no new reason exists
  if (candidateIntent !== "OTHER" && !invitedCheckin && dryIncoming) {
    for (let i = recentOutgoing.length - 1; i >= 0; i -= 1) {
      const prevText = recentOutgoing[i]!.text!.trim();
      const prevIntent = classifyConversationalIntent(prevText);
      if (
        prevIntent === candidateIntent ||
        (prevIntent !== "OTHER" &&
          candidateIntent === "GENERIC_ACTIVITY_CHECKIN")
      ) {
        const reason: RepetitionRejectionReason =
          candidateIntent === "GENERIC_WELLBEING_CHECKIN"
            ? "repeated_generic_wellbeing_checkin"
            : "repeated_generic_activity_checkin";
        return {
          rejected: true,
          reason,
          matchedPrevious: prevText,
          correctionHint:
            `Your previous candidate ("${candidate}") repeated the same generic check-in already sent recently ("${prevText}"). ` +
            `Do NOT ask another activity or status check-in. Pivot with a playful observation, light tease, or specific curiosity hook.`
        };
      }
    }
  }

  // 3. Structural / semantic similarity for repeated questions without clarification request
  const candidateIsQuestion = candidate.includes("?");
  if (candidateIsQuestion && !invitedCheckin) {
    const candNorm = normalizeText(candidate);
    const candTokens = contentTokens(candidate);
    for (let i = recentOutgoing.length - 1; i >= 0; i -= 1) {
      const prevText = recentOutgoing[i]!.text!.trim();
      if (!prevText.includes("?")) continue;

      const prevNorm = normalizeText(prevText);
      if (candNorm === prevNorm) {
        return {
          rejected: true,
          reason: "repeated_question_similarity",
          matchedPrevious: prevText,
          correctionHint:
            `Your previous candidate ("${candidate}") repeated a question already asked recently ("${prevText}"). ` +
            `Ask something fresh or make a playful statement instead.`
        };
      }

      const sim = jaccardSimilarity(candTokens, contentTokens(prevText));
      if (sim.shared >= 3 && sim.score >= 0.72) {
        return {
          rejected: true,
          reason: "repeated_question_similarity",
          matchedPrevious: prevText,
          correctionHint:
            `Your previous candidate ("${candidate}") is too similar to a question already asked recently ("${prevText}"). ` +
            `Take a completely different conversational angle.`
        };
      }
    }
  }

  return { rejected: false };
}

export interface UrgencyAssessment {
  isUrgent: boolean;
  reasons: string[];
  matchedKeywords: string[];
}

const EMERGENCY_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "emergency_keyword", regex: /\b(emergency|urgent|asap|immediately|right away|911|help me)\b/i },
  { label: "time_critical", regex: /\b(locked out|flight|hospital|bleeding|accident|deadline|expires in|within \d+ min)\b/i },
  { label: "time_sensitive_today", regex: /\b(right now|on my way|waiting outside|at the door|need this now)\b/i }
];

/**
 * Lightweight, deterministic urgency heuristic suitable for <1ms Worker/DO execution.
 * Urgency may shorten reply wait time, but never bypasses safety or approval checks.
 */
export function detectUrgency(
  text: string | null | undefined,
  ownerKeywords: readonly string[] = []
): UrgencyAssessment {
  if (!text || text.trim().length === 0) {
    return { isUrgent: false, reasons: [], matchedKeywords: [] };
  }

  const normalized = text.trim();
  const reasons: string[] = [];
  const matchedKeywords: string[] = [];

  for (const pattern of EMERGENCY_PATTERNS) {
    if (pattern.regex.test(normalized)) {
      reasons.push(pattern.label);
    }
  }

  const lower = normalized.toLowerCase();
  for (const rawKeyword of ownerKeywords) {
    const keyword = rawKeyword.trim().toLowerCase();
    if (keyword.length > 0 && lower.includes(keyword)) {
      matchedKeywords.push(rawKeyword.trim());
      if (!reasons.includes("owner_keyword")) {
        reasons.push("owner_keyword");
      }
    }
  }

  return {
    isUrgent: reasons.length > 0,
    reasons,
    matchedKeywords
  };
}

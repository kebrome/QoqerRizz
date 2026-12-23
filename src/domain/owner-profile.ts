import { z } from "zod";
import type { OwnerPersonalityProfileRecord } from "../ports/repositories.js";

export const ownerIdentityFieldsSchema = z.object({
  preferredName: z.string().trim().min(1).max(60).optional(),
  age: z.number().int().min(18).max(120).optional(),
  gender: z.string().trim().min(1).max(60).optional(),
  occupationOrStudies: z.string().trim().min(1).max(120).optional(),
  personalityDescription: z.string().trim().min(1).max(240).optional(),
  communicationStyle: z.string().trim().min(1).max(200).optional(),
  humorPreferences: z.string().trim().min(1).max(200).optional(),
  datingPreferences: z.string().trim().min(1).max(240).optional(),
  likesAndDislikes: z.string().trim().min(1).max(280).optional(),
  personalBoundaries: z.string().trim().min(1).max(280).optional(),
  otherContext: z.string().trim().min(1).max(280).optional()
});

export type OwnerIdentityProfile = z.infer<typeof ownerIdentityFieldsSchema>;
export type OwnerProfileFieldKey = keyof OwnerIdentityProfile;

export interface OwnerProfileFieldMeta {
  key: OwnerProfileFieldKey;
  section: "basic" | "personality" | "context";
  label: string;
  question: string;
  example: string;
  maxLength: number;
}

export const OWNER_PROFILE_FIELDS: readonly OwnerProfileFieldMeta[] = [
  {
    key: "preferredName",
    section: "basic",
    label: "Preferred Name",
    question: "What name or nickname do you prefer to go by?",
    example: "e.g. Alex",
    maxLength: 60
  },
  {
    key: "age",
    section: "basic",
    label: "Age",
    question: "How old are you? (Optional — enter a number 18+ or tap Skip)",
    example: "e.g. 24",
    maxLength: 3
  },
  {
    key: "gender",
    section: "basic",
    label: "Gender",
    question: "How do you describe your gender? (Optional)",
    example: "e.g. Man / Woman / Non-binary",
    maxLength: 60
  },
  {
    key: "occupationOrStudies",
    section: "basic",
    label: "Occupation / Studies",
    question: "What do you do for work or study?",
    example: "e.g. Software engineer / Architecture student",
    maxLength: 120
  },
  {
    key: "personalityDescription",
    section: "personality",
    label: "Personality",
    question: "How would you describe your personality in a sentence?",
    example: "e.g. Laid-back, curious, a bit teasing once comfortable",
    maxLength: 240
  },
  {
    key: "communicationStyle",
    section: "personality",
    label: "Communication Style",
    question: "How do you like to text people?",
    example: "e.g. Short, warm, confident, not overly formal",
    maxLength: 200
  },
  {
    key: "humorPreferences",
    section: "personality",
    label: "Humor Style",
    question: "What kind of humor feels natural for you?",
    example: "e.g. Dry sarcasm, light teasing, self-deprecating jokes",
    maxLength: 200
  },
  {
    key: "datingPreferences",
    section: "personality",
    label: "Dating & Chat Preferences",
    question: "What are your dating or conversation preferences?",
    example: "e.g. Keep things playful and low-pressure, move toward coffee dates",
    maxLength: 240
  },
  {
    key: "likesAndDislikes",
    section: "context",
    label: "Likes & Dislikes",
    question: "Any key likes or dislikes Qoqer should keep in mind?",
    example: "e.g. Love coffee, late-night walks, sci-fi; hate small talk",
    maxLength: 280
  },
  {
    key: "personalBoundaries",
    section: "context",
    label: "Personal Boundaries",
    question: "What should Qoqer never say or do on your behalf?",
    example: "e.g. Never use cheesy pickup lines or sound needy",
    maxLength: 280
  },
  {
    key: "otherContext",
    section: "context",
    label: "Other Useful Info",
    question: "Anything else you'd like Qoqer to know about you?",
    example: "e.g. Just moved to a new city, into photography",
    maxLength: 280
  }
] as const;

export function getOwnerProfileFieldMeta(
  key: OwnerProfileFieldKey
): OwnerProfileFieldMeta {
  const found = OWNER_PROFILE_FIELDS.find((f) => f.key === key);
  if (!found) {
    throw new Error(`Unknown owner profile field: ${String(key)}`);
  }
  return found;
}

export function normalizeOwnerIdentityProfile(
  raw: Partial<OwnerIdentityProfile>
): OwnerIdentityProfile {
  const cleaned: Record<string, unknown> = {};
  for (const field of OWNER_PROFILE_FIELDS) {
    const val = raw[field.key];
    if (field.key === "age") {
      if (
        typeof val === "number" &&
        Number.isInteger(val) &&
        val >= 18 &&
        val <= 120
      ) {
        cleaned.age = val;
      }
      continue;
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        cleaned[field.key] = trimmed.slice(0, field.maxLength);
      }
    }
  }
  return ownerIdentityFieldsSchema.parse(cleaned);
}

export function validateOwnerProfileFieldInput(
  key: OwnerProfileFieldKey,
  rawText: string
): { ok: true; value: string | number } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "Please enter a non-empty value or tap Skip." };
  }
  const meta = getOwnerProfileFieldMeta(key);
  if (key === "age") {
    if (!/^\d{1,3}$/.test(trimmed)) {
      return {
        ok: false,
        error: "Please enter your age as a whole number (18–120), or tap Skip."
      };
    }
    const parsedAge = Number(trimmed);
    if (!Number.isInteger(parsedAge) || parsedAge < 18 || parsedAge > 120) {
      return {
        ok: false,
        error: "Age must be between 18 and 120, or tap Skip."
      };
    }
    return { ok: true, value: parsedAge };
  }
  if (trimmed.length > meta.maxLength) {
    return {
      ok: false,
      error: `Please keep ${meta.label} under ${meta.maxLength} characters (currently ${trimmed.length}).`
    };
  }
  return { ok: true, value: trimmed };
}

export function extractOwnerIdentityProfile(
  record: OwnerPersonalityProfileRecord | null
): OwnerIdentityProfile {
  if (!record) return {};
  const toneObj = record.toneTraitsJson ?? {};
  const rawIdentity =
    typeof toneObj.identity === "object" && toneObj.identity !== null
      ? (toneObj.identity as Record<string, unknown>)
      : {};

  const candidate: Record<string, unknown> = {
    ...rawIdentity
  };
  if (
    typeof candidate.personalBoundaries !== "string" &&
    Array.isArray(record.boundariesJson) &&
    record.boundariesJson.length > 0
  ) {
    candidate.personalBoundaries = record.boundariesJson.join("; ");
  }

  return normalizeOwnerIdentityProfile(candidate as Partial<OwnerIdentityProfile>);
}

export function hasAnyOwnerProfileData(profile: OwnerIdentityProfile): boolean {
  return OWNER_PROFILE_FIELDS.some((f) => profile[f.key] !== undefined);
}

export function buildOwnerProfilePersistencePayload(
  profile: OwnerIdentityProfile
): {
  toneTraitsJson: Record<string, unknown>;
  boundariesJson: string[];
  knownFactsJson: string[];
  styleExamplesJson: string[];
  sourceSummary: string;
} {
  const normalized = normalizeOwnerIdentityProfile(profile);
  const { personalBoundaries, ...identityWithoutBoundaries } = normalized;

  const boundariesJson = personalBoundaries ? [personalBoundaries] : [];
  const knownFactsJson: string[] = [];
  if (normalized.preferredName) {
    knownFactsJson.push(`Preferred name: ${normalized.preferredName}`);
  }
  if (normalized.occupationOrStudies) {
    knownFactsJson.push(`Occupation/studies: ${normalized.occupationOrStudies}`);
  }
  if (normalized.likesAndDislikes) {
    knownFactsJson.push(`Likes/dislikes: ${normalized.likesAndDislikes}`);
  }
  if (normalized.otherContext) {
    knownFactsJson.push(`Context: ${normalized.otherContext}`);
  }

  const hasData = hasAnyOwnerProfileData(normalized);

  return {
    toneTraitsJson: {
      schemaVersion: 1,
      source: "OWNER_PROVIDED",
      identity: identityWithoutBoundaries
    },
    boundariesJson,
    knownFactsJson,
    styleExamplesJson: [],
    sourceSummary: hasData ? "OWNER_PROVIDED" : "CLEARED_BY_OWNER"
  };
}

/**
 * Compact, privacy-conscious projection of owner-provided profile for AI reply generation.
 * Omits empty fields and preserves OWNER_PROVIDED provenance.
 */
export function buildCompactOwnerProfileForAi(
  record: OwnerPersonalityProfileRecord
): {
  source: "OWNER_PROVIDED" | "LEGACY";
  preferredName?: string;
  personality?: string;
  communicationStyle?: string;
  humorPreferences?: string;
  datingPreferences?: string;
  boundaries: string[];
  identityContext: string[];
} | null {
  const toneObj = record.toneTraitsJson ?? {};
  const isV1 = toneObj.schemaVersion === 1;
  if (!isV1) {
    // Preserve backward compatibility for legacy non-v1 test/seeded profiles
    return {
      source: "LEGACY",
      boundaries: record.boundariesJson,
      identityContext: record.knownFactsJson
    };
  }

  const extracted = extractOwnerIdentityProfile(record);
  if (!hasAnyOwnerProfileData(extracted)) {
    return null;
  }

  const identityContext: string[] = [];
  if (extracted.occupationOrStudies) {
    identityContext.push(`Occupation/studies: ${extracted.occupationOrStudies}`);
  }
  if (extracted.likesAndDislikes) {
    identityContext.push(`Likes/dislikes: ${extracted.likesAndDislikes}`);
  }
  if (extracted.otherContext) {
    identityContext.push(`Context: ${extracted.otherContext}`);
  }

  return {
    source: "OWNER_PROVIDED",
    ...(extracted.preferredName ? { preferredName: extracted.preferredName } : {}),
    ...(extracted.personalityDescription
      ? { personality: extracted.personalityDescription }
      : {}),
    ...(extracted.communicationStyle
      ? { communicationStyle: extracted.communicationStyle }
      : {}),
    ...(extracted.humorPreferences
      ? { humorPreferences: extracted.humorPreferences }
      : {}),
    ...(extracted.datingPreferences
      ? { datingPreferences: extracted.datingPreferences }
      : {}),
    boundaries: record.boundariesJson,
    identityContext
  };
}

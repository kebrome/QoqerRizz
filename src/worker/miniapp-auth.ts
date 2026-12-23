import { z } from "zod";

const DEFAULT_INIT_DATA_MAX_AGE_SEC = 300; // 5 minutes
const DEFAULT_SESSION_TTL_SEC = 3600; // 1 hour
const MAX_CLOCK_SKEW_SEC = 30;

const telegramMiniAppUserSchema = z.object({
  id: z.number().int().positive().refine(Number.isSafeInteger),
  first_name: z.string().min(1).optional(),
  last_name: z.string().optional(),
  username: z.string().optional()
});

export type VerifiedTelegramMiniAppUser = z.infer<typeof telegramMiniAppUserSchema>;

export type InitDataVerifyResult =
  | {
      ok: true;
      user: VerifiedTelegramMiniAppUser;
      authDate: number;
    }
  | {
      ok: false;
      reason:
        | "missing_init_data"
        | "duplicate_parameter"
        | "missing_hash"
        | "invalid_hash_format"
        | "invalid_signature"
        | "missing_auth_date"
        | "invalid_auth_date"
        | "auth_date_expired"
        | "auth_date_future"
        | "missing_user"
        | "invalid_user";
    };

export type MiniAppSessionScope = "onboarding" | "setup" | "app";

export interface MiniAppTokenTgUser {
  id: number;
  username: string | null;
  displayName: string | null;
}

const tokenTgUserSchema = z.object({
  id: z.number().int().positive().refine(Number.isSafeInteger),
  username: z.string().nullable(),
  displayName: z.string().nullable()
});

const sessionPayloadSchema = z.object({
  aud: z.literal("miniapp"),
  ver: z.literal(1),
  scope: z.enum(["onboarding", "setup", "app"]),
  sub: z.string().min(1),
  tgHash: z.string().regex(/^[0-9a-f]{64}$/),
  tgUser: tokenTgUserSchema.optional(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive()
});

export type MiniAppSessionVerifyResult =
  | {
      ok: true;
      scope: MiniAppSessionScope;
      ownerId: string;
      tgHash: string;
      tgUser?: MiniAppTokenTgUser | undefined;
      iat: number;
      exp: number;
    }
  | {
      ok: false;
      reason:
        | "missing_secret"
        | "missing_token"
        | "malformed_token"
        | "invalid_signature"
        | "invalid_payload"
        | "iat_future"
        | "expired";
    };

const encoder = new TextEncoder();

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  const b64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return new Uint8Array(sig);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies Telegram Mini App `initData` using Telegram's official two-stage
 * HMAC-SHA256 procedure (`HMAC-SHA256("WebAppData", botToken)` -> `HMAC-SHA256(secret, data_check_string)`).
 */
export async function verifyTelegramInitData(input: {
  initData: string;
  botToken: string;
  nowSec?: number;
  maxAgeSec?: number;
}): Promise<InitDataVerifyResult> {
  const raw = input.initData.trim();
  if (!raw) {
    return { ok: false, reason: "missing_init_data" };
  }

  const params = new URLSearchParams(raw);
  const seenKeys = new Set<string>();
  for (const [k] of params.entries()) {
    if (seenKeys.has(k)) {
      return { ok: false, reason: "duplicate_parameter" };
    }
    seenKeys.add(k);
  }

  const hashHex = params.get("hash");
  if (!hashHex) {
    return { ok: false, reason: "missing_hash" };
  }
  const providedHashBytes = hexToBytes(hashHex);
  if (!providedHashBytes || providedHashBytes.byteLength !== 32) {
    return { ok: false, reason: "invalid_hash_format" };
  }

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = await hmacSha256(
    encoder.encode("WebAppData"),
    input.botToken
  );
  const expectedHashBytes = await hmacSha256(secretKey, dataCheckString);

  if (!constantTimeEqualBytes(expectedHashBytes, providedHashBytes)) {
    return { ok: false, reason: "invalid_signature" };
  }

  const authDateRaw = params.get("auth_date");
  if (!authDateRaw) {
    return { ok: false, reason: "missing_auth_date" };
  }
  if (!/^\d+$/.test(authDateRaw)) {
    return { ok: false, reason: "invalid_auth_date" };
  }
  const authDate = Number.parseInt(authDateRaw, 10);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    return { ok: false, reason: "invalid_auth_date" };
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = input.maxAgeSec ?? DEFAULT_INIT_DATA_MAX_AGE_SEC;
  if (authDate > nowSec + MAX_CLOCK_SKEW_SEC) {
    return { ok: false, reason: "auth_date_future" };
  }
  if (nowSec - authDate > maxAgeSec) {
    return { ok: false, reason: "auth_date_expired" };
  }

  const userRaw = params.get("user");
  if (!userRaw) {
    return { ok: false, reason: "missing_user" };
  }
  let parsedUserJson: unknown;
  try {
    parsedUserJson = JSON.parse(userRaw);
  } catch {
    return { ok: false, reason: "invalid_user" };
  }
  const userResult = telegramMiniAppUserSchema.safeParse(parsedUserJson);
  if (!userResult.success) {
    return { ok: false, reason: "invalid_user" };
  }

  return {
    ok: true,
    user: userResult.data,
    authDate
  };
}

export async function createMiniAppSessionToken(input: {
  ownerId: string;
  telegramUserId: number;
  secret: string;
  scope?: MiniAppSessionScope | undefined;
  tgUser?: MiniAppTokenTgUser | undefined;
  nowSec?: number | undefined;
  ttlSec?: number | undefined;
}): Promise<{ token: string; expiresAtSec: number; scope: MiniAppSessionScope }> {
  if (!input.secret || input.secret.length < 32) {
    throw new Error("MINIAPP_SESSION_SECRET must be >= 32 chars");
  }
  const scope: MiniAppSessionScope = input.scope ?? "app";
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const defaultTtl = scope === "onboarding" ? 1800 : DEFAULT_SESSION_TTL_SEC;
  const ttlSec = input.ttlSec ?? defaultTtl;
  const expiresAtSec = nowSec + ttlSec;

  const payload = {
    aud: "miniapp" as const,
    ver: 1 as const,
    scope,
    sub: input.ownerId,
    tgHash: await sha256Hex(String(input.telegramUserId)),
    ...(input.tgUser ? { tgUser: input.tgUser } : {}),
    iat: nowSec,
    exp: expiresAtSec
  };

  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sigBytes = await hmacSha256(encoder.encode(input.secret), payloadB64);
  const sigB64 = toBase64Url(sigBytes);

  return {
    token: `${payloadB64}.${sigB64}`,
    expiresAtSec,
    scope
  };
}

export async function verifyMiniAppSessionToken(input: {
  token: string;
  secret?: string;
  nowSec?: number;
}): Promise<MiniAppSessionVerifyResult> {
  if (!input.secret || input.secret.length < 32) {
    return { ok: false, reason: "missing_secret" };
  }
  const trimmed = input.token.trim();
  if (!trimmed) {
    return { ok: false, reason: "missing_token" };
  }

  const parts = trimmed.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "malformed_token" };
  }
  const [payloadB64, sigB64] = parts;
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig || providedSig.byteLength !== 32) {
    return { ok: false, reason: "malformed_token" };
  }

  const expectedSig = await hmacSha256(encoder.encode(input.secret), payloadB64);
  if (!constantTimeEqualBytes(expectedSig, providedSig)) {
    return { ok: false, reason: "invalid_signature" };
  }

  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) {
    return { ok: false, reason: "invalid_payload" };
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }
  const parsed = sessionPayloadSchema.safeParse(rawJson);
  if (!parsed.success) {
    return { ok: false, reason: "invalid_payload" };
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  if (parsed.data.exp <= parsed.data.iat) {
    return { ok: false, reason: "invalid_payload" };
  }
  if (parsed.data.iat > nowSec + MAX_CLOCK_SKEW_SEC) {
    return { ok: false, reason: "iat_future" };
  }
  if (parsed.data.exp <= nowSec) {
    return { ok: false, reason: "expired" };
  }

  return {
    ok: true,
    scope: parsed.data.scope,
    ownerId: parsed.data.sub,
    tgHash: parsed.data.tgHash,
    ...(parsed.data.tgUser ? { tgUser: parsed.data.tgUser } : {}),
    iat: parsed.data.iat,
    exp: parsed.data.exp
  };
}

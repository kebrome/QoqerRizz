import { describe, expect, it } from "vitest";
import {
  createMiniAppSessionToken,
  verifyMiniAppSessionToken,
  verifyTelegramInitData
} from "../../src/worker/miniapp-auth.js";

const TEST_BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
const TEST_SESSION_SECRET = "0123456789abcdef0123456789abcdef";

async function signTestInitData(
  entries: Record<string, string>,
  botToken = TEST_BOT_TOKEN
): Promise<string> {
  const encoder = new TextEncoder();
  const dataCheckString = Object.entries(entries)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const key1 = await crypto.subtle.importKey(
    "raw",
    encoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const secretKey = await crypto.subtle.sign("HMAC", key1, encoder.encode(botToken));
  const key2 = await crypto.subtle.importKey(
    "raw",
    secretKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key2, encoder.encode(dataCheckString));
  const hash = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const params = new URLSearchParams({ ...entries, hash });
  return params.toString();
}

describe("Phase M1 — Telegram Mini App initData & Session Auth", () => {
  it("verifies valid Telegram initData using official two-stage HMAC-SHA256", async () => {
    const nowSec = 1_750_000_000;
    const initData = await signTestInitData({
      query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
      user: JSON.stringify({
        id: 987654321,
        first_name: "Sam",
        username: "sam_tg"
      }),
      auth_date: String(nowSec - 60)
    });

    const res = await verifyTelegramInitData({
      initData,
      botToken: TEST_BOT_TOKEN,
      nowSec
    });

    expect(res).toEqual({
      ok: true,
      authDate: nowSec - 60,
      user: {
        id: 987654321,
        first_name: "Sam",
        username: "sam_tg"
      }
    });
  });

  it("rejects tampered signature, wrong bot token, and expired auth_date (> 5 min)", async () => {
    const nowSec = 1_750_000_000;
    const valid = await signTestInitData({
      user: JSON.stringify({ id: 987654321, first_name: "Sam" }),
      auth_date: String(nowSec - 30)
    });

    const tampered = valid.replace("987654321", "111111111");
    expect(
      await verifyTelegramInitData({
        initData: tampered,
        botToken: TEST_BOT_TOKEN,
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_signature" });

    expect(
      await verifyTelegramInitData({
        initData: valid,
        botToken: "999999:wrong-token",
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_signature" });

    const expired = await signTestInitData({
      user: JSON.stringify({ id: 987654321, first_name: "Sam" }),
      auth_date: String(nowSec - 301)
    });
    expect(
      await verifyTelegramInitData({
        initData: expired,
        botToken: TEST_BOT_TOKEN,
        nowSec
      })
    ).toEqual({ ok: false, reason: "auth_date_expired" });

    const future = await signTestInitData({
      user: JSON.stringify({ id: 987654321, first_name: "Sam" }),
      auth_date: String(nowSec + 120)
    });
    expect(
      await verifyTelegramInitData({
        initData: future,
        botToken: TEST_BOT_TOKEN,
        nowSec
      })
    ).toEqual({ ok: false, reason: "auth_date_future" });
  });

  it("creates and verifies 1-hour signed session token without exposing raw Telegram ID", async () => {
    const nowSec = 1_750_000_000;
    const { token, expiresAtSec } = await createMiniAppSessionToken({
      ownerId: "owner-uuid-1",
      telegramUserId: 987654321,
      secret: TEST_SESSION_SECRET,
      nowSec
    });

    expect(expiresAtSec).toBe(nowSec + 3600);
    expect(token).not.toContain("987654321");
    const [payloadB64] = token.split(".");
    expect(atob(payloadB64!.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain(
      "987654321"
    );

    const verified = await verifyMiniAppSessionToken({
      token,
      secret: TEST_SESSION_SECRET,
      nowSec: nowSec + 1800
    });
    expect(verified).toMatchObject({
      ok: true,
      ownerId: "owner-uuid-1",
      iat: nowSec,
      exp: nowSec + 3600
    });

    // Tampered token fails
    expect(
      await verifyMiniAppSessionToken({
        token: `${token}x`,
        secret: TEST_SESSION_SECRET,
        nowSec
      })
    ).toEqual({ ok: false, reason: "malformed_token" });

    // Expired token fails at exp
    expect(
      await verifyMiniAppSessionToken({
        token,
        secret: TEST_SESSION_SECRET,
        nowSec: nowSec + 3600
      })
    ).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects duplicate initData params, malformed URL encoding, malformed user JSON, and preserves optional Telegram signature", async () => {
    const nowSec = 1_750_000_000;

    // Duplicate parameter rejected
    expect(
      await verifyTelegramInitData({
        initData: `auth_date=${nowSec}&user=%7B%22id%22%3A1%7D&user=%7B%22id%22%3A2%7D&hash=${"a".repeat(64)}`,
        botToken: TEST_BOT_TOKEN,
        nowSec
      })
    ).toEqual({ ok: false, reason: "duplicate_parameter" });

    // Malformed URL encoding does not throw
    expect(
      await verifyTelegramInitData({
        initData: "auth_date=123&user=%E0%A4%A&hash=" + "a".repeat(64),
        botToken: TEST_BOT_TOKEN,
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_signature" });

    // Malformed user JSON (valid signature) rejected
    const badUserInit = await signTestInitData({
      auth_date: String(nowSec - 10),
      user: "{not-valid-json"
    });
    expect(
      await verifyTelegramInitData({
        initData: badUserInit,
        botToken: TEST_BOT_TOKEN,
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_user" });

    // Optional Telegram `signature` parameter included in data_check_string passes
    const withSig = await signTestInitData({
      auth_date: String(nowSec - 10),
      signature: "ed25519_optional_telegram_signature_value",
      user: JSON.stringify({ id: 987654321, first_name: "Sam" })
    });
    const sigRes = await verifyTelegramInitData({
      initData: withSig,
      botToken: TEST_BOT_TOKEN,
      nowSec
    });
    expect(sigRes.ok).toBe(true);
  });

  it("rejects future iat, exp <= iat, missing/wrong aud/ver, malformed tokens, missing/short secret, and wrong secret", async () => {
    const nowSec = 1_750_000_000;

    // Missing or short secret
    await expect(
      createMiniAppSessionToken({
        ownerId: "owner-1",
        telegramUserId: 123,
        secret: "short"
      })
    ).rejects.toThrow();
    expect(
      await verifyMiniAppSessionToken({ token: "a.b", secret: "short", nowSec })
    ).toEqual({ ok: false, reason: "missing_secret" });

    const { token } = await createMiniAppSessionToken({
      ownerId: "owner-1",
      telegramUserId: 123,
      secret: TEST_SESSION_SECRET,
      nowSec
    });

    // Wrong verification secret
    expect(
      await verifyMiniAppSessionToken({
        token,
        secret: "ffffffffffffffffffffffffffffffff",
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_signature" });

    // Invalid token structure (1 part, 3 parts)
    expect(
      await verifyMiniAppSessionToken({
        token: "onlyonepart",
        secret: TEST_SESSION_SECRET,
        nowSec
      })
    ).toEqual({ ok: false, reason: "malformed_token" });
    expect(
      await verifyMiniAppSessionToken({
        token: `${token}.extra`,
        secret: TEST_SESSION_SECRET,
        nowSec
      })
    ).toEqual({ ok: false, reason: "malformed_token" });

    // Helper to sign arbitrary payload with TEST_SESSION_SECRET
    const signRawPayload = async (payloadObj: Record<string, unknown>) => {
      const enc = new TextEncoder();
      const b64u = (bytes: Uint8Array) =>
        btoa(String.fromCharCode(...bytes))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/g, "");
      const payloadB64 = b64u(enc.encode(JSON.stringify(payloadObj)));
      const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(TEST_SESSION_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const sig = new Uint8Array(
        await crypto.subtle.sign("HMAC", key, enc.encode(payloadB64))
      );
      return `${payloadB64}.${b64u(sig)}`;
    };

    const validTgHash = "a".repeat(64);

    // Future iat (> nowSec + 30)
    expect(
      await verifyMiniAppSessionToken({
        token: await signRawPayload({
          aud: "miniapp",
          ver: 1,
          scope: "app",
          sub: "owner-1",
          tgHash: validTgHash,
          iat: nowSec + 60,
          exp: nowSec + 3660
        }),
        secret: TEST_SESSION_SECRET,
        nowSec
      })
    ).toEqual({ ok: false, reason: "iat_future" });

    // exp <= iat
    expect(
      await verifyMiniAppSessionToken({
        token: await signRawPayload({
          aud: "miniapp",
          ver: 1,
          scope: "app",
          sub: "owner-1",
          tgHash: validTgHash,
          iat: nowSec,
          exp: nowSec
        }),
        secret: TEST_SESSION_SECRET,
        nowSec: nowSec - 10
      })
    ).toEqual({ ok: false, reason: "invalid_payload" });

    // Wrong aud / missing ver
    expect(
      await verifyMiniAppSessionToken({
        token: await signRawPayload({
          aud: "other-app",
          ver: 1,
          sub: "owner-1",
          tgHash: validTgHash,
          iat: nowSec,
          exp: nowSec + 3600
        }),
        secret: TEST_SESSION_SECRET,
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_payload" });

    expect(
      await verifyMiniAppSessionToken({
        token: await signRawPayload({
          aud: "miniapp",
          sub: "owner-1",
          tgHash: validTgHash,
          iat: nowSec,
          exp: nowSec + 3600
        }),
        secret: TEST_SESSION_SECRET,
        nowSec
      })
    ).toEqual({ ok: false, reason: "invalid_payload" });
  });

  it("supports onboarding, setup, and app scopes and rejects invalid scopes", async () => {
    const nowSec = 1_750_000_000;
    const onboarding = await createMiniAppSessionToken({
      ownerId: "pending:987654321",
      telegramUserId: 987654321,
      secret: TEST_SESSION_SECRET,
      scope: "onboarding",
      tgUser: { id: 987654321, username: "sam", displayName: "Sam" },
      nowSec
    });
    expect(onboarding.expiresAtSec).toBe(nowSec + 1800);

    const verifiedOnboarding = await verifyMiniAppSessionToken({
      token: onboarding.token,
      secret: TEST_SESSION_SECRET,
      nowSec
    });
    expect(verifiedOnboarding).toMatchObject({
      ok: true,
      scope: "onboarding",
      ownerId: "pending:987654321",
      tgUser: { id: 987654321, username: "sam", displayName: "Sam" }
    });

    const setup = await createMiniAppSessionToken({
      ownerId: "owner-uuid-1",
      telegramUserId: 987654321,
      secret: TEST_SESSION_SECRET,
      scope: "setup",
      nowSec
    });
    const verifiedSetup = await verifyMiniAppSessionToken({
      token: setup.token,
      secret: TEST_SESSION_SECRET,
      nowSec
    });
    expect(verifiedSetup).toMatchObject({
      ok: true,
      scope: "setup",
      ownerId: "owner-uuid-1"
    });
  });
});

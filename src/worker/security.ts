/**
 * Constant-time comparison for Telegram's `X-Telegram-Bot-Api-Secret-Token` header.
 */
export function verifyTelegramWebhookSecret(
  providedHeader: string | null,
  expectedSecret: string
): boolean {
  if (!providedHeader || !expectedSecret) {
    return false;
  }

  const encoder = new TextEncoder();
  const a = encoder.encode(providedHeader);
  const b = encoder.encode(expectedSecret);

  if (a.byteLength !== b.byteLength) {
    return false;
  }

  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Escapes dynamic text for safe inclusion in Telegram Bot API HTML messages.
 *
 * Telegram's HTML parser requires `&`, `<`, and `>` to be entity-encoded.
 * Quotes (`"` and `'`) are also encoded so values are safe inside attributes
 * such as `<a href="...">` and never break entity parsing.
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

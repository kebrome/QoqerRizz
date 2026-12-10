import type { WorkerEnv } from "../config/env.js";
import type { OutboxDispatcher } from "../application/outbox-dispatcher.js";
import type { IngestRepository } from "../ports/repositories.js";
import { telegramUpdateSchema } from "../telegram/schemas.js";
import { verifyTelegramWebhookSecret } from "./security.js";

export interface WebhookDeps {
  env: WorkerEnv;
  ingestRepo: IngestRepository;
  outboxDispatcher: OutboxDispatcher;
  waitUntil: (promise: Promise<unknown>) => void;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

export async function handleConfigBotWebhook(
  request: Request,
  deps: Pick<WebhookDeps, "env" | "ingestRepo">
): Promise<Response> {
  const secret = request.headers.get("x-telegram-bot-api-secret-token");
  if (!verifyTelegramWebhookSecret(secret, deps.env.CONFIG_BOT_WEBHOOK_SECRET)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let rawJson: unknown;
  try {
    rawJson = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const parsed = telegramUpdateSchema.safeParse(rawJson);
  if (!parsed.success) {
    return jsonResponse({ error: "Invalid Telegram update" }, 400);
  }

  const result = await deps.ingestRepo.recordConfigUpdateAtomically(
    parsed.data.update_id
  );

  return jsonResponse({
    ok: true,
    bot: "CONFIG",
    deduplicated: result.deduplicated
  });
}

export async function handleBusinessBotWebhook(
  request: Request,
  deps: WebhookDeps
): Promise<Response> {
  const secret = request.headers.get("x-telegram-bot-api-secret-token");
  if (!verifyTelegramWebhookSecret(secret, deps.env.BUSINESS_BOT_WEBHOOK_SECRET)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let rawJson: unknown;
  try {
    rawJson = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const parsed = telegramUpdateSchema.safeParse(rawJson);
  if (!parsed.success) {
    return jsonResponse({ error: "Invalid Telegram update" }, 400);
  }

  const update = parsed.data;

  if (update.business_connection) {
    const res = await deps.ingestRepo.ingestBusinessConnectionAtomically(
      update.update_id,
      update.business_connection
    );

    if (res.outboxEventId) {
      deps.waitUntil(
        deps.outboxDispatcher.dispatchWithQueueFallback(res.outboxEventId)
      );
    }

    return jsonResponse({
      ok: true,
      type: "business_connection",
      deduplicated: res.deduplicated,
      stale: res.stale
    });
  }

  if (update.business_message) {
    if (!update.business_message.business_connection_id) {
      return jsonResponse({ error: "Missing business_connection_id" }, 400);
    }

    const res = await deps.ingestRepo.ingestBusinessMessageAtomically({
      updateId: update.update_id,
      message: update.business_message,
      businessBotId: deps.env.BUSINESS_BOT_ID
    });

    if (res.outboxEventId) {
      deps.waitUntil(
        deps.outboxDispatcher.dispatchWithQueueFallback(res.outboxEventId)
      );
    }

    return jsonResponse({
      ok: true,
      type: "business_message",
      deduplicated: res.deduplicated,
      staged: res.staged,
      eligible: res.eligible,
      reconciledDraftId: res.reconciledDraftId
    });
  }

  if (update.edited_business_message) {
    if (!update.edited_business_message.business_connection_id) {
      return jsonResponse({ error: "Missing business_connection_id" }, 400);
    }

    const res = await deps.ingestRepo.ingestEditedBusinessMessageAtomically({
      updateId: update.update_id,
      message: update.edited_business_message
    });

    return jsonResponse({
      ok: true,
      type: "edited_business_message",
      deduplicated: res.deduplicated,
      staged: res.staged
    });
  }

  if (update.deleted_business_messages) {
    const res = await deps.ingestRepo.ingestDeletedBusinessMessagesAtomically({
      updateId: update.update_id,
      deleted: update.deleted_business_messages
    });

    return jsonResponse({
      ok: true,
      type: "deleted_business_messages",
      deduplicated: res.deduplicated,
      staged: res.staged
    });
  }

  return jsonResponse({ ok: true, ignored: true });
}

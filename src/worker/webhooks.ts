import type { WorkerEnv } from "../config/env.js";
import type { ConfigBotService } from "../application/config-bot-service.js";
import type { NotificationDispatcher } from "../application/notification-dispatcher.js";
import type { OutboxDispatcher } from "../application/outbox-dispatcher.js";
import type { IngestRepository } from "../ports/repositories.js";
import type { TelegramGateway } from "../ports/telegram-gateway.js";
import { telegramUpdateSchema } from "../telegram/schemas.js";
import { verifyTelegramWebhookSecret } from "./security.js";

export interface WebhookDeps {
  env: WorkerEnv;
  ingestRepo: IngestRepository;
  outboxDispatcher: OutboxDispatcher;
  notificationDispatcher?: NotificationDispatcher;
  telegramGateway?: Pick<TelegramGateway, "readBusinessMessage">;
  outboxQueue?: {
    send: (
      msg: { outboxEventId: string } | { notificationId: string; briefId?: string },
      options?: { delaySeconds?: number }
    ) => Promise<unknown>;
  };
  configBotService?: ConfigBotService;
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
  deps: Pick<WebhookDeps, "env" | "ingestRepo" | "configBotService">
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

  if (deps.configBotService) {
    const res = await deps.configBotService.handleUpdate(parsed.data);
    return jsonResponse({
      ok: true,
      bot: "CONFIG",
      handled: res.handled
    });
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

    if (res.reactivationNotificationId && deps.notificationDispatcher) {
      deps.waitUntil(
        deps.notificationDispatcher.dispatchNotification(
          res.reactivationNotificationId
        )
      );
    }

    return jsonResponse({
      ok: true,
      type: "business_connection",
      deduplicated: res.deduplicated,
      stale: res.stale,
      suppressed: res.suppressed
    });
  }

  if (update.business_message) {
    if (!update.business_message.business_connection_id) {
      return jsonResponse({ error: "Missing business_connection_id" }, 400);
    }

    const ingestStart = performance.now();
    const res = await deps.ingestRepo.ingestBusinessMessageAtomically({
      updateId: update.update_id,
      message: update.business_message,
      businessBotId: deps.env.BUSINESS_BOT_ID
    });
    const ingestMs = Math.round(performance.now() - ingestStart);

    const outboxIds =
      res.outboxEventIds && res.outboxEventIds.length > 0
        ? res.outboxEventIds
        : res.outboxEventId
          ? [res.outboxEventId]
          : [];

    const scheduleStart = performance.now();
    for (const outboxId of outboxIds) {
      deps.waitUntil(
        deps.outboxDispatcher.dispatchWithQueueFallback(outboxId)
      );
    }

    if (
      res.readReceipt &&
      !res.deduplicated &&
      deps.telegramGateway?.readBusinessMessage
    ) {
      const readInput = res.readReceipt;
      deps.waitUntil(
        deps.telegramGateway
          .readBusinessMessage(readInput)
          .then((ack) => {
            if (!ack.ok) {
              console.warn(
                JSON.stringify({
                  stage: "business_read_receipt",
                  ok: false,
                  kind: ack.classification.kind
                })
              );
            }
          })
          .catch(() => {
            console.warn(
              JSON.stringify({
                stage: "business_read_receipt",
                ok: false,
                kind: "UNEXPECTED_ERROR"
              })
            );
          })
      );
    }
    const outboxScheduleMs = Math.round(performance.now() - scheduleStart);

    console.info(
      JSON.stringify({
        stage: "business_webhook_ingest",
        ingestMs,
        outboxScheduleMs,
        webhookTotalMs: Math.round(performance.now() - ingestStart),
        deduplicated: res.deduplicated,
        staged: res.staged,
        eligible: res.eligible
      })
    );

    if (res.configNotificationId && deps.notificationDispatcher) {
      const notificationId = res.configNotificationId;
      const briefId = res.stagedBriefId ?? undefined;
      deps.waitUntil(
        deps.notificationDispatcher
          .dispatchNotification(notificationId)
          .then(async (outcome) => {
            if (outcome === "FAILED_RETRYABLE" && deps.outboxQueue) {
              await deps.outboxQueue
                .send(
                  briefId ? { notificationId, briefId } : { notificationId },
                  { delaySeconds: 15 }
                )
                .catch(() => {});
            }
          })
          .catch(async () => {
            if (deps.outboxQueue) {
              await deps.outboxQueue
                .send(
                  briefId ? { notificationId, briefId } : { notificationId },
                  { delaySeconds: 15 }
                )
                .catch(() => {});
            }
          })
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

import { z } from "zod";
import { DeferredBurstScheduler } from "../adapters/deferred-burst-scheduler.js";
import { OutboxDispatcher } from "../application/outbox-dispatcher.js";
import { DEFAULT_TIMING } from "../config/defaults.js";
import { parseWorkerEnv } from "../config/env.js";
import { DrizzleIngestRepository } from "../db/repositories/ingest-repo.js";
import { DrizzleOutboxRepository } from "../db/repositories/outbox-repo.js";
import {
  handleBusinessBotWebhook,
  handleConfigBotWebhook
} from "./webhooks.js";

export interface CloudflareWorkerBindings {
  [key: string]: unknown;
  OUTBOX_RETRY_QUEUE: Queue<{ outboxEventId: string }>;
}

const outboxQueueMessageSchema = z.object({
  outboxEventId: z.string().uuid()
});

function buildServices(bindings: CloudflareWorkerBindings) {
  const env = parseWorkerEnv(bindings);
  const ingestRepo = new DrizzleIngestRepository(env.DATABASE_URL);
  const outboxRepo = new DrizzleOutboxRepository(env.DATABASE_URL);
  const burstScheduler = new DeferredBurstScheduler();
  const outboxDispatcher = new OutboxDispatcher(
    outboxRepo,
    burstScheduler,
    bindings.OUTBOX_RETRY_QUEUE,
    ingestRepo
  );

  return { env, ingestRepo, outboxRepo, outboxDispatcher };
}

export default {
  async fetch(
    request: Request,
    bindings: CloudflareWorkerBindings,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/healthz") {
      return new Response(
        JSON.stringify({
          status: "ok",
          appEnv: String(bindings.APP_ENV ?? "unknown")
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" }
        }
      );
    }

    const { env, ingestRepo, outboxDispatcher } = buildServices(bindings);

    if (request.method === "POST" && url.pathname === "/webhooks/config-bot") {
      return handleConfigBotWebhook(request, { env, ingestRepo });
    }

    if (request.method === "POST" && url.pathname === "/webhooks/business-bot") {
      return handleBusinessBotWebhook(request, {
        env,
        ingestRepo,
        outboxDispatcher,
        waitUntil: (promise) => ctx.waitUntil(promise)
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(
    batch: MessageBatch<unknown>,
    bindings: CloudflareWorkerBindings
  ): Promise<void> {
    const { outboxRepo, outboxDispatcher } = buildServices(bindings);
    const isDlq = batch.queue === "outbox-dlq";

    for (const msg of batch.messages) {
      const parsed = outboxQueueMessageSchema.safeParse(msg.body);
      if (!parsed.success) {
        msg.ack();
        continue;
      }

      const { outboxEventId } = parsed.data;

      if (isDlq) {
        await outboxRepo.reconcileDlqEvent(
          outboxEventId,
          DEFAULT_TIMING.outboxMaxAttempts
        );
        msg.ack();
        continue;
      }

      const outcome = await outboxDispatcher.dispatchById(
        outboxEventId,
        "queue"
      );

      if (
        outcome === "DELIVERED" ||
        outcome === "DEFERRED" ||
        outcome === "ACTIVE_LEASE_ACK" ||
        outcome === "SKIPPED" ||
        outcome === "FAILED_PERMANENT"
      ) {
        msg.ack();
      } else {
        msg.retry();
      }
    }
  },

  async scheduled(
    _controller: ScheduledController,
    bindings: CloudflareWorkerBindings
  ): Promise<void> {
    const { outboxDispatcher } = buildServices(bindings);
    await outboxDispatcher.runCronRecoverySweep();
  }
};

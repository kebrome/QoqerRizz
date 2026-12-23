import { z } from "zod";
import { sql } from "drizzle-orm";
import { DeferredBurstScheduler } from "../adapters/deferred-burst-scheduler.js";
import { DurableObjectBurstScheduler } from "../adapters/do-burst-scheduler.js";
import { TelegramFetchGateway } from "../adapters/telegram-fetch-gateway.js";
import { ConfigBotService } from "../application/config-bot-service.js";
import { DraftSendService } from "../application/draft-send-service.js";
import { MiniAppService } from "../application/miniapp-service.js";
import { NotificationDispatcher } from "../application/notification-dispatcher.js";
import { OutboxDispatcher } from "../application/outbox-dispatcher.js";
import { PendingReplayService } from "../application/pending-replay-service.js";
import {
  DrizzleStuckStateMetricsReader,
  runReliabilityMonitoring,
  type StuckStateMetricsReader
} from "../application/reliability-monitor.js";
import { DEFAULT_TIMING } from "../config/defaults.js";
import { parseWorkerEnv } from "../config/env.js";
import { createHttpDb } from "../db/index.js";
import { DrizzleBurstRepository } from "../db/repositories/burst-repo.js";
import { DrizzleConversationBriefRepository } from "../db/repositories/brief-repo.js";
import { DrizzleBusinessConnectionRepository } from "../db/repositories/connection-repo.js";
import { DrizzleContactControlRepository } from "../db/repositories/contact-control-repo.js";
import { DrizzleDraftGenerationRepository } from "../db/repositories/draft-generation-repo.js";
import { DrizzleDraftSendRepository } from "../db/repositories/draft-send-repo.js";
import { DrizzleIngestRepository } from "../db/repositories/ingest-repo.js";
import { DrizzleLearningSignalRepository } from "../db/repositories/learning-signal-repo.js";
import { DrizzleNotificationRepository } from "../db/repositories/notification-repo.js";
import { DrizzleOutboxRepository } from "../db/repositories/outbox-repo.js";
import { DrizzleOwnerRepository } from "../db/repositories/owner-repo.js";
import { DrizzlePersonalityRepository } from "../db/repositories/personality-repo.js";
import { ChatBurstDO } from "../durable-objects/chat-burst-do.js";
import { handleMiniAppApiRequest } from "./miniapp-api.js";
import {
  handleBusinessBotWebhook,
  handleConfigBotWebhook
} from "./webhooks.js";

export { ChatBurstDO };

export interface CloudflareWorkerBindings {
  [key: string]: unknown;
  ASSETS?: { fetch: (request: Request) => Promise<Response> };
  OUTBOX_RETRY_QUEUE: Queue<
    { outboxEventId: string } | { notificationId: string; briefId?: string }
  >;
  CHAT_BURST_DO?: DurableObjectNamespace;
}

const outboxQueueMessageSchema = z.union([
  z.object({
    outboxEventId: z.string().uuid()
  }),
  z.object({
    notificationId: z.string().uuid(),
    briefId: z.string().uuid().optional()
  })
]);

export async function handleReadyz(
  checkDb: () => Promise<unknown>,
  timeoutMs = 2500
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      checkDb(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("readiness_timeout")), timeoutMs);
      })
    ]);
    return new Response(
      JSON.stringify({ status: "ready", database: "ok" }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  } catch {
    return new Response(
      JSON.stringify({ status: "not_ready", database: "unavailable" }),
      { status: 503, headers: { "content-type": "application/json" } }
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function processNotificationRetryMessage(input: {
  notificationId: string;
  briefId?: string;
  briefRepo: { isBriefPendingConfirmation: (briefId: string) => Promise<boolean> };
  notificationRepo?: {
    markStaleConfirmationNotificationTerminal?: (
      id: string,
      reason: string
    ) => Promise<boolean>;
  };
  notificationDispatcher: { dispatchNotification: (id: string) => Promise<string> };
}): Promise<"ACK" | "RETRY"> {
  if (input.briefId) {
    const stillPending = await input.briefRepo.isBriefPendingConfirmation(
      input.briefId
    );
    if (!stillPending) {
      await input.notificationRepo?.markStaleConfirmationNotificationTerminal?.(
        input.notificationId,
        "brief_confirmation_expired_or_inactive"
      );
      return "ACK";
    }
  }

  const outcome = await input.notificationDispatcher.dispatchNotification(
    input.notificationId
  );
  return outcome === "FAILED_RETRYABLE" ? "RETRY" : "ACK";
}

function buildServices(
  bindings: CloudflareWorkerBindings,
  waitUntil: (promise: Promise<unknown>) => void
) {
  const env = parseWorkerEnv(bindings);
  const ingestRepo = new DrizzleIngestRepository(env.DATABASE_URL);
  const outboxRepo = new DrizzleOutboxRepository(env.DATABASE_URL);
  const ownerRepo = new DrizzleOwnerRepository(env.DATABASE_URL);
  const connectionRepo = new DrizzleBusinessConnectionRepository(env.DATABASE_URL);
  const notificationRepo = new DrizzleNotificationRepository(env.DATABASE_URL);
  const briefRepo = new DrizzleConversationBriefRepository(env.DATABASE_URL);
  const contactControlRepo = new DrizzleContactControlRepository(env.DATABASE_URL);
  const personalityRepo = new DrizzlePersonalityRepository(env.DATABASE_URL);
  const draftSendRepo = new DrizzleDraftSendRepository(env.DATABASE_URL);
  const burstRepo = new DrizzleBurstRepository(env.DATABASE_URL);
  const learningSignalRepo = new DrizzleLearningSignalRepository(env.DATABASE_URL);
  const draftGenerationRepo = new DrizzleDraftGenerationRepository(
    env.DATABASE_URL,
    learningSignalRepo
  );

  const telegramGateway = new TelegramFetchGateway(
    env.CONFIG_BOT_TOKEN,
    env.BUSINESS_BOT_TOKEN
  );
  const notificationDispatcher = new NotificationDispatcher(
    notificationRepo,
    telegramGateway,
    briefRepo
  );
  const pendingReplayService = new PendingReplayService(
    connectionRepo,
    ingestRepo
  );
  const draftSendService = new DraftSendService(
    draftSendRepo,
    telegramGateway,
    notificationDispatcher
  );
  const burstScheduler = bindings.CHAT_BURST_DO
    ? new DurableObjectBurstScheduler(bindings.CHAT_BURST_DO)
    : new DeferredBurstScheduler();
  const outboxDispatcher = new OutboxDispatcher(
    outboxRepo,
    burstScheduler,
    bindings.OUTBOX_RETRY_QUEUE,
    ingestRepo,
    notificationDispatcher,
    pendingReplayService,
    draftSendService,
    env.BUSINESS_BOT_ID,
    burstRepo
  );

  const configBotService = new ConfigBotService({
    env,
    ownerRepo,
    connectionRepo,
    notificationRepo,
    notificationDispatcher,
    pendingReplayService,
    telegramGateway,
    draftGenerationRepo,
    briefRepo,
    contactControlRepo,
    personalityRepo,
    outboxQueue: bindings.OUTBOX_RETRY_QUEUE,
    outboxDispatcher,
    waitUntil
  });

  const miniAppService = new MiniAppService({
    configBotToken: env.CONFIG_BOT_TOKEN,
    miniAppSessionSecret: env.MINIAPP_SESSION_SECRET,
    ownerRepo,
    connectionRepo,
    contactControlRepo,
    draftGenerationRepo,
    briefRepo,
    personalityRepo,
    outboxDispatcher,
    outboxQueue: bindings.OUTBOX_RETRY_QUEUE,
    telegramGateway,
    waitUntil
  });

  return {
    env,
    ingestRepo,
    outboxRepo,
    briefRepo,
    notificationRepo,
    outboxDispatcher,
    notificationDispatcher,
    configBotService,
    miniAppService,
    telegramGateway
  };
}

export async function runScheduledRecoveryAndMonitoring(input: {
  outboxDispatcher: { runCronRecoverySweep: () => Promise<unknown> };
  telegramGateway: Pick<TelegramFetchGateway, "getBusinessWebhookInfo">;
  metricsReader: StuckStateMetricsReader;
}): Promise<void> {
  await input.outboxDispatcher.runCronRecoverySweep();
  await runReliabilityMonitoring({
    telegramGateway: input.telegramGateway,
    metricsReader: input.metricsReader
  });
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

    if (request.method === "GET" && url.pathname === "/readyz") {
      try {
        const env = parseWorkerEnv(bindings);
        return await handleReadyz(() =>
          createHttpDb(env.DATABASE_URL).execute(sql`SELECT 1`)
        );
      } catch {
        return new Response(
          JSON.stringify({ status: "not_ready", database: "unavailable" }),
          { status: 503, headers: { "content-type": "application/json" } }
        );
      }
    }

    const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
    const {
      env,
      ingestRepo,
      outboxDispatcher,
      notificationDispatcher,
      configBotService,
      miniAppService,
      telegramGateway
    } = buildServices(bindings, waitUntil);

    if (url.pathname.startsWith("/api/miniapp/")) {
      return handleMiniAppApiRequest({
        request,
        url,
        miniAppService,
        miniAppSessionSecret: env.MINIAPP_SESSION_SECRET
      });
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return new Response(
        JSON.stringify({
          error: {
            code: "NOT_FOUND",
            message: "Endpoint not found."
          }
        }),
        {
          status: 404,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff"
          }
        }
      );
    }

    if (request.method === "POST" && url.pathname === "/webhooks/config-bot") {
      return handleConfigBotWebhook(request, {
        env,
        ingestRepo,
        configBotService
      });
    }

    if (request.method === "POST" && url.pathname === "/webhooks/business-bot") {
      return handleBusinessBotWebhook(request, {
        env,
        ingestRepo,
        outboxDispatcher,
        notificationDispatcher,
        telegramGateway,
        outboxQueue: bindings.OUTBOX_RETRY_QUEUE,
        waitUntil
      });
    }

    if (bindings.ASSETS && request.method === "GET") {
      return bindings.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(
    batch: MessageBatch<unknown>,
    bindings: CloudflareWorkerBindings,
    ctx: ExecutionContext
  ): Promise<void> {
    const {
      outboxRepo,
      briefRepo,
      notificationRepo,
      outboxDispatcher,
      notificationDispatcher
    } = buildServices(bindings, (p) => ctx.waitUntil(p));
    const isDlq =
      batch.queue === "outbox-dlq" || batch.queue.endsWith("-dlq");

    for (const msg of batch.messages) {
      const parsed = outboxQueueMessageSchema.safeParse(msg.body);
      if (!parsed.success) {
        msg.ack();
        continue;
      }

      if ("notificationId" in parsed.data) {
        if (isDlq) {
          msg.ack();
          continue;
        }
        const action = await processNotificationRetryMessage({
          notificationId: parsed.data.notificationId,
          ...(parsed.data.briefId ? { briefId: parsed.data.briefId } : {}),
          briefRepo,
          notificationRepo,
          notificationDispatcher
        });
        if (action === "RETRY") {
          msg.retry({ delaySeconds: 30 });
        } else {
          msg.ack();
        }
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

      const consumeStart = performance.now();
      const queueWaitMs = Math.max(0, Date.now() - msg.timestamp.getTime());
      const outcome = await outboxDispatcher.dispatchById(
        outboxEventId,
        "queue"
      );
      console.info(
        JSON.stringify({
          stage: "queue_consume_timing",
          kind: "outbox",
          queueWaitMs,
          outcome,
          totalMs: Math.round(performance.now() - consumeStart)
        })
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
    bindings: CloudflareWorkerBindings,
    ctx: ExecutionContext
  ): Promise<void> {
    const { env, outboxDispatcher, telegramGateway } = buildServices(
      bindings,
      (p) => ctx.waitUntil(p)
    );
    const metricsReader = new DrizzleStuckStateMetricsReader(
      createHttpDb(env.DATABASE_URL)
    );
    await runScheduledRecoveryAndMonitoring({
      outboxDispatcher,
      telegramGateway,
      metricsReader
    });
  }
};

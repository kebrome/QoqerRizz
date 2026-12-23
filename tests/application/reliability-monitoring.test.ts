import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TelegramFetchGateway } from "../../src/adapters/telegram-fetch-gateway.js";
import {
  DrizzleStuckStateMetricsReader,
  runReliabilityMonitoring,
  type StuckStateMetrics
} from "../../src/application/reliability-monitor.js";
import { runScheduledRecoveryAndMonitoring } from "../../src/worker/index.js";

describe("Phase R1 — Recovery Speed & Monitoring", () => {
  it("getBusinessWebhookInfo parses webhook health and strips query params from webhook URL", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            url: "https://qoqer-rizz-staging.qoqer-rizz.workers.dev/webhooks/telegram/business?secret=top-secret",
            pending_update_count: 3,
            last_error_date: 1700000000,
            last_error_message: "Wrong response from the webhook: 502 Bad Gateway"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const gateway = new TelegramFetchGateway(
      "111:config-secret",
      "222:business-secret-token",
      fetchMock as unknown as typeof fetch
    );

    const info = await gateway.getBusinessWebhookInfo();

    expect(info).toEqual({
      hasWebhookUrl: true,
      webhookOriginPath: "https://qoqer-rizz-staging.qoqer-rizz.workers.dev/webhooks/telegram/business",
      pendingUpdateCount: 3,
      lastErrorDate: 1700000000,
      lastErrorMessage: "Wrong response from the webhook: 502 Bad Gateway"
    });
    expect(JSON.stringify(info)).not.toContain("top-secret");
    expect(JSON.stringify(info)).not.toContain("business-secret-token");
  });

  it("getBusinessWebhookInfo returns null on timeout or network failure without throwing", async () => {
    const fetchMock = vi.fn(async () => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const gateway = new TelegramFetchGateway(
      "111:config-secret",
      "222:business-secret-token",
      fetchMock as unknown as typeof fetch
    );

    await expect(gateway.getBusinessWebhookInfo()).resolves.toBeNull();
  });

  it("sanitizes and truncates lastErrorMessage and never logs tokens or PII", async () => {
    const longDetail = "x".repeat(250);
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: {
            url: "https://example.com/webhooks/telegram/business?token=abc",
            pending_update_count: 1,
            last_error_date: 1700000100,
            last_error_message: `Failed calling https://api.telegram.org/bot222:business-secret-token/sendMessage?chat_id=999 ${longDetail}`
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const gateway = new TelegramFetchGateway(
      "111:config-secret",
      "222:business-secret-token",
      fetchMock as unknown as typeof fetch
    );

    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    await runReliabilityMonitoring({
      telegramGateway: gateway,
      metricsReader: {
        readStuckStateMetrics: async () => ({
          pendingOutboxOldestAgeSec: null,
          failedPermanentOutboxCount: 0,
          pendingBurstOldestAgeSec: null,
          expiredProcessingBurstCount: 0,
          failedBurstCount: 0,
          failedBurstOldestAgeSec: null,
          failedBurstByCode: {},
          retryableDraftCount: 0,
          pendingNotificationCount: 0
        })
      },
      logInfo: (line) => infoLogs.push(line),
      logWarn: (line) => warnLogs.push(line)
    });

    expect(warnLogs).toHaveLength(0);
    expect(infoLogs).toHaveLength(2);
    const webhookLog = JSON.parse(infoLogs[0]!) as Record<string, unknown>;
    expect(webhookLog.stage).toBe("webhook_health_monitor");
    expect(webhookLog.status).toBe("degraded");
    expect(webhookLog.webhookOriginPath).toBe("https://example.com/webhooks/telegram/business");
    expect(typeof webhookLog.lastErrorMessage).toBe("string");
    expect((webhookLog.lastErrorMessage as string).length).toBeLessThanOrEqual(200);
    expect(infoLogs.join("\n")).not.toContain("business-secret-token");
    expect(infoLogs.join("\n")).not.toContain("token=abc");
    expect(infoLogs.join("\n")).not.toContain("chat_id=999");
  });

  it("logs both empty and non-empty stuck-state metrics accurately", async () => {
    const emptyMetrics: StuckStateMetrics = {
      pendingOutboxOldestAgeSec: null,
      failedPermanentOutboxCount: 0,
      pendingBurstOldestAgeSec: null,
      expiredProcessingBurstCount: 0,
      failedBurstCount: 0,
      failedBurstOldestAgeSec: null,
      failedBurstByCode: {},
      retryableDraftCount: 0,
      pendingNotificationCount: 0
    };
    const populatedMetrics: StuckStateMetrics = {
      pendingOutboxOldestAgeSec: 120,
      failedPermanentOutboxCount: 2,
      pendingBurstOldestAgeSec: 45,
      expiredProcessingBurstCount: 1,
      failedBurstCount: 3,
      failedBurstOldestAgeSec: 600,
      failedBurstByCode: { INVALID_OUTPUT: 2, TIMEOUT: 1 },
      retryableDraftCount: 3,
      pendingNotificationCount: 4
    };

    const logs: string[] = [];
    await runReliabilityMonitoring({
      telegramGateway: {
        getBusinessWebhookInfo: async () => ({
          hasWebhookUrl: true,
          webhookOriginPath: "https://example.com/webhooks/telegram/business",
          pendingUpdateCount: 0,
          lastErrorDate: null,
          lastErrorMessage: null
        })
      },
      metricsReader: { readStuckStateMetrics: async () => emptyMetrics },
      logInfo: (line) => logs.push(line)
    });
    await runReliabilityMonitoring({
      telegramGateway: {
        getBusinessWebhookInfo: async () => ({
          hasWebhookUrl: true,
          webhookOriginPath: "https://example.com/webhooks/telegram/business",
          pendingUpdateCount: 0,
          lastErrorDate: null,
          lastErrorMessage: null
        })
      },
      metricsReader: { readStuckStateMetrics: async () => populatedMetrics },
      logInfo: (line) => logs.push(line)
    });

    const emptyStuck = JSON.parse(logs[1]!) as Record<string, unknown>;
    const populatedStuck = JSON.parse(logs[3]!) as Record<string, unknown>;
    expect(emptyStuck).toEqual({ stage: "stuck_state_monitor", ...emptyMetrics });
    expect(populatedStuck).toEqual({
      stage: "stuck_state_monitor",
      ...populatedMetrics
    });
  });

  it("DrizzleStuckStateMetricsReader computes bounded ages and counts from DB rows", async () => {
    const now = new Date("2026-12-19T12:05:00.000Z");
    const results = [
      [{ oldest: new Date("2026-12-19T12:03:00.000Z") }],
      [{ cnt: 2 }],
      [{ oldest: "2026-12-19T12:04:15.000Z" }],
      [{ cnt: 1 }],
      [{ cnt: 2, oldest: new Date("2026-12-19T11:55:00.000Z") }],
      [
        { code: "INVALID_OUTPUT", cnt: 1 },
        { code: "TIMEOUT", cnt: 1 }
      ],
      [{ cnt: 4 }],
      [{ cnt: 3 }]
    ];
    let idx = 0;
    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => {
            const current = results[idx++] ?? [];
            return Object.assign(Promise.resolve(current), {
              groupBy: () => ({
                limit: async () => current
              })
            });
          }
        })
      })
    };

    const reader = new DrizzleStuckStateMetricsReader(mockDb as never);
    const metrics = await reader.readStuckStateMetrics(now);

    expect(metrics).toEqual({
      pendingOutboxOldestAgeSec: 120,
      failedPermanentOutboxCount: 2,
      pendingBurstOldestAgeSec: 45,
      expiredProcessingBurstCount: 1,
      failedBurstCount: 2,
      failedBurstOldestAgeSec: 600,
      failedBurstByCode: { INVALID_OUTPUT: 1, TIMEOUT: 1 },
      retryableDraftCount: 4,
      pendingNotificationCount: 3
    });
  });

  it("monitoring failure never interrupts scheduled recovery sweep", async () => {
    const runCronRecoverySweep = vi.fn(async () => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await expect(
        runScheduledRecoveryAndMonitoring({
          outboxDispatcher: { runCronRecoverySweep },
          telegramGateway: {
            getBusinessWebhookInfo: async () => {
              throw new Error("telegram_timeout");
            }
          },
          metricsReader: {
            readStuckStateMetrics: async () => {
              throw new Error("postgres://user:secret@host/db");
            }
          }
        })
      ).resolves.toBeUndefined();

      expect(runCronRecoverySweep).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const logged = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).not.toContain("secret");
      expect(logged).not.toContain("postgres://");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("configures 5-minute recovery Cron triggers in both production and staging", () => {
    const wranglerToml = readFileSync(
      resolve(process.cwd(), "wrangler.toml"),
      "utf8"
    );
    const matches = wranglerToml.match(/crons\s*=\s*\["\*\/5 \* \* \* \*"\]/g) ?? [];
    expect(matches).toHaveLength(2);
    expect(wranglerToml).not.toContain("*/30 * * * *");
  });
});

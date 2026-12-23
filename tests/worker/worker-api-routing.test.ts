import { describe, expect, it, vi } from "vitest";
import worker, { type CloudflareWorkerBindings } from "../../src/worker/index.js";

function createWorkerTestBindings() {
  const assetsFetch = vi.fn(
    async (_request: Request) =>
      new Response("<!doctype html><html><body>Mini App</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" }
      })
  );

  const bindings: CloudflareWorkerBindings = {
    APP_ENV: "development",
    SYNTHETIC_DATA_ONLY: "true",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/qoqer_test",
    CONFIG_BOT_TOKEN: "123456:CONFIG_TEST_TOKEN",
    CONFIG_BOT_WEBHOOK_SECRET: "config-webhook-secret-123456",
    BUSINESS_BOT_TOKEN: "654321:BUSINESS_TEST_TOKEN",
    BUSINESS_BOT_WEBHOOK_SECRET: "business-webhook-secret-123456",
    BUSINESS_BOT_ID: "654321",
    AI_PROVIDER: "mock",
    MINIAPP_SESSION_SECRET: "test-miniapp-session-secret-at-least-32-chars!!",
    ASSETS: { fetch: assetsFetch },
    OUTBOX_RETRY_QUEUE: {
      send: vi.fn(async () => {})
    } as unknown as CloudflareWorkerBindings["OUTBOX_RETRY_QUEUE"]
  };

  const ctx = {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn()
  } as unknown as ExecutionContext;

  return { bindings, ctx, assetsFetch };
}

describe("Worker /api/* fallback and static asset routing", () => {
  it("returns JSON 404 for GET /api/other without calling ASSETS", async () => {
    const { bindings, ctx, assetsFetch } = createWorkerTestBindings();
    const res = await worker.fetch(
      new Request("https://qoqer-rizz-staging.qoqer-rizz.workers.dev/api/other"),
      bindings,
      ctx
    );

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Endpoint not found."
      }
    });
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it("returns JSON 404 for GET /api/miniapp (without trailing slash) without calling ASSETS", async () => {
    const { bindings, ctx, assetsFetch } = createWorkerTestBindings();
    const res = await worker.fetch(
      new Request("https://qoqer-rizz-staging.qoqer-rizz.workers.dev/api/miniapp"),
      bindings,
      ctx
    );

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Endpoint not found."
      }
    });
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it("routes GET /api/miniapp/bootstrap to the Mini App API handler without calling ASSETS", async () => {
    const { bindings, ctx, assetsFetch } = createWorkerTestBindings();
    const res = await worker.fetch(
      new Request(
        "https://qoqer-rizz-staging.qoqer-rizz.workers.dev/api/miniapp/bootstrap"
      ),
      bindings,
      ctx
    );

    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      error: {
        code: "UNAUTHORIZED",
        message: "Missing authorization token."
      }
    });
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it("serves the SPA via ASSETS for normal frontend routes", async () => {
    const { bindings, ctx, assetsFetch } = createWorkerTestBindings();
    const res = await worker.fetch(
      new Request("https://qoqer-rizz-staging.qoqer-rizz.workers.dev/"),
      bindings,
      ctx
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(assetsFetch).toHaveBeenCalledTimes(1);
  });
});

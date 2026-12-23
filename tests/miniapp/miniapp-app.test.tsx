// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MiniAppApiClient } from "../../miniapp/src/api";
import { App } from "../../miniapp/src/App";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function createMockApiHarness(options?: {
  connected?: boolean;
  drafts?: Array<Record<string, unknown>>;
  expireOnBootstrap?: boolean;
  initialScope?: "onboarding" | "setup" | "app";
  setupConnectionReady?: boolean;
  initialProfile?: Record<string, unknown>;
}) {
  let connected = options?.connected ?? true;
  let sessionScope: "onboarding" | "setup" | "app" =
    options?.initialScope ?? "app";
  let setupConnectionReady = options?.setupConnectionReady ?? false;
  let profile: Record<string, unknown> = options?.initialProfile ?? {
    preferredName: "Alex"
  };
  const calls: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
  let currentMode: "APPROVAL" | "AUTO" = "APPROVAL";
  let contactPaused = false;
  let armedBrief: Record<string, unknown> | null = null;
  let drafts = options?.drafts ?? [
    {
      id: "55555555-5555-4555-8555-555555555555",
      contactId: "33333333-3333-4333-8333-333333333333",
      contactLabel: "Maya (@maya)",
      draftText: "Only if you bring the good coffee.",
      replyRationale: "Playful callback",
      createdAt: "2026-01-02T01:00:00.000Z",
      status: "PENDING_APPROVAL"
    }
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;

    calls.push({ method, path, auth, body });

    if (method === "POST" && path === "/api/miniapp/auth/session") {
      return jsonRes({
        sessionScope,
        token: `signed-${sessionScope}-token-xyz`,
        expiresAt: "2026-12-19T18:00:00.000Z",
        owner: {
          displayName: "Alex",
          username: "alex",
          status: sessionScope === "app" ? "ACTIVE" : "ONBOARDING",
          onboardingStep:
            sessionScope === "app"
              ? "COMPLETED"
              : sessionScope === "setup"
                ? "TONE_SETUP"
                : "CONSENT_PENDING"
        }
      });
    }

    if (method === "POST" && path === "/api/miniapp/onboarding/consent") {
      sessionScope = "setup";
      return jsonRes({
        sessionScope: "setup",
        token: "signed-setup-token-xyz",
        expiresAt: "2026-12-19T18:00:00.000Z",
        owner: {
          displayName: "Alex",
          username: "alex",
          status: "ONBOARDING",
          onboardingStep: "TONE_SETUP"
        }
      });
    }

    if (method === "GET" && path === "/api/miniapp/onboarding/state") {
      return jsonRes({
        owner: {
          displayName: "Alex",
          username: "alex",
          status: "ONBOARDING",
          onboardingStep: "TONE_SETUP"
        },
        settings: {
          replyMode: currentMode,
          defaultNewContactTone: "warm, confident",
          burstWindowSec: 8,
          maxWaitSec: 30,
          autoPauseOnOwnerReplyMin: 30
        },
        connection: {
          connected: false,
          status: setupConnectionReady ? "PENDING_ONBOARDING" : null,
          isEnabled: setupConnectionReady,
          assistantEnabled: true,
          canReply: setupConnectionReady,
          canReadMessages: false,
          label: null
        },
        setupConnectionReady,
        profile,
        businessBotUsername: "QoqerRizzBizBot",
        botChatReady: false
      });
    }

    if (method === "PUT" && path === "/api/miniapp/onboarding/profile") {
      profile = body;
      return jsonRes({ profile });
    }

    if (method === "PATCH" && path === "/api/miniapp/onboarding/settings") {
      currentMode = body.replyMode ?? currentMode;
      return jsonRes({
        settings: {
          replyMode: currentMode,
          defaultNewContactTone: "warm, confident",
          burstWindowSec: 8,
          maxWaitSec: 30,
          autoPauseOnOwnerReplyMin: 30
        }
      });
    }

    if (method === "GET" && path === "/api/miniapp/onboarding/connection-guide") {
      return jsonRes({
        businessBotUsername: "QoqerRizzBizBot",
        connection: {
          connected: false,
          status: setupConnectionReady ? "PENDING_ONBOARDING" : null,
          isEnabled: setupConnectionReady,
          assistantEnabled: true,
          canReply: setupConnectionReady,
          canReadMessages: false,
          label: null
        },
        setupConnectionReady
      });
    }

    if (method === "POST" && path === "/api/miniapp/onboarding/complete") {
      if (!setupConnectionReady) {
        return jsonRes(
          {
            error: {
              code: "TELEGRAM_NOT_CONNECTED",
              message: "Not connected"
            }
          },
          409
        );
      }
      sessionScope = "app";
      connected = true;
      return jsonRes({
        sessionScope: "app",
        token: "signed-app-token-xyz",
        expiresAt: "2026-12-19T18:00:00.000Z",
        owner: {
          displayName: "Alex",
          username: "alex",
          status: "ACTIVE",
          onboardingStep: "COMPLETED"
        },
        connection: {
          connected: true,
          status: "ACTIVE",
          isEnabled: true,
          assistantEnabled: true,
          canReply: true,
          canReadMessages: false,
          label: "Personal Telegram"
        }
      });
    }

    if (options?.expireOnBootstrap && path === "/api/miniapp/bootstrap") {
      return jsonRes(
        { error: { code: "UNAUTHORIZED", message: "Expired" } },
        401
      );
    }

    if (method === "GET" && path === "/api/miniapp/bootstrap") {
      return jsonRes({
        owner: {
          displayName: "Alex",
          username: "alex",
          status: "ACTIVE",
          onboardingStep: "COMPLETED"
        },
        settings: {
          replyMode: currentMode,
          defaultNewContactTone: "warm, confident",
          burstWindowSec: 8,
          maxWaitSec: 30,
          autoPauseOnOwnerReplyMin: 30
        },
        connection: {
          connected,
          status: connected ? "ACTIVE" : "DISCONNECTED",
          isEnabled: connected,
          assistantEnabled: true,
          canReply: connected,
          canReadMessages: connected,
          label: "Personal Telegram"
        },
        profile: {
          preferredName: "Alex"
        },
        pendingDraftCount: drafts.length,
        armedBrief
      });
    }

    if (method === "GET" && path === "/api/miniapp/drafts") {
      return jsonRes({ drafts });
    }

    if (method === "GET" && path === "/api/miniapp/contacts") {
      return jsonRes({
        contacts: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            label: "Maya (@maya)",
            displayName: "Maya",
            username: "maya",
            isPaused: contactPaused,
            updatedAt: "2026-01-02T01:00:00.000Z",
            activeBrief: null,
            pendingDraftCount: drafts.length
          }
        ]
      });
    }

    if (
      method === "POST" &&
      path === "/api/miniapp/drafts/55555555-5555-4555-8555-555555555555/approve"
    ) {
      drafts = [];
      return jsonRes({ outcome: "APPROVED", status: "APPROVED" });
    }

    if (
      method === "POST" &&
      path === "/api/miniapp/drafts/55555555-5555-4555-8555-555555555555/edit-approve"
    ) {
      drafts = [];
      return jsonRes({ outcome: "APPROVED", status: "APPROVED" });
    }

    if (method === "POST" && path === "/api/miniapp/briefs") {
      armedBrief = {
        id: "77777777-7777-4777-8777-777777777777",
        scope: "ARMED",
        contactId: null,
        goal: body.goal,
        desiredStyle: body.desiredStyle,
        backgroundContext: body.backgroundContext,
        boundaries: body.boundaries,
        status: "ARMED",
        expiresAt: "2026-12-31T00:00:00.000Z",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z"
      };
      return jsonRes({ brief: armedBrief }, 201);
    }

    if (
      method === "POST" &&
      path === "/api/miniapp/contacts/33333333-3333-4333-8333-333333333333/takeover"
    ) {
      contactPaused = true;
      return jsonRes({
        contactId: "33333333-3333-4333-8333-333333333333",
        isPaused: true
      });
    }

    if (
      method === "PUT" &&
      path === "/api/miniapp/contacts/33333333-3333-4333-8333-333333333333/brief"
    ) {
      return jsonRes({
        brief: {
          id: "88888888-8888-4888-8888-888888888888",
          scope: "CONTACT",
          contactId: "33333333-3333-4333-8333-333333333333",
          ...body,
          status: "ACTIVE",
          expiresAt: "2026-12-31T00:00:00.000Z",
          createdAt: "2026-12-19T00:00:00.000Z",
          updatedAt: "2026-12-19T00:00:00.000Z"
        }
      });
    }

    if (method === "PATCH" && path === "/api/miniapp/settings") {
      currentMode = body.replyMode ?? currentMode;
      return jsonRes({
        settings: {
          replyMode: currentMode,
          defaultNewContactTone: body.defaultNewContactTone ?? "warm, confident",
          burstWindowSec: body.burstWindowSec ?? 8,
          maxWaitSec: body.maxWaitSec ?? 30,
          autoPauseOnOwnerReplyMin: 30
        }
      });
    }

    if (method === "PUT" && path === "/api/miniapp/profile") {
      return jsonRes({ profile: body });
    }

    return jsonRes({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
  });

  const client = new MiniAppApiClient(undefined, fetchMock as typeof fetch);
  return { client, calls };
}

describe("QoqerRizz Mini App Frontend (M3)", () => {
  it("prompts to open from Telegram when initData is missing", async () => {
    const { client, calls } = createMockApiHarness();
    render(<App apiClient={client} initDataOverride="" />);

    expect(await screen.findByText("Open from Telegram")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("authenticates with initData, keeps token in memory only, and displays Home with pending reply", async () => {
    const { client, calls } = createMockApiHarness();
    render(<App apiClient={client} initDataOverride="auth_date=1700000000&hash=abc" />);

    expect(await screen.findByText("Pending Replies (1)")).toBeTruthy();
    expect(screen.getByText("Review First")).toBeTruthy();
    expect(screen.getByText("Only if you bring the good coffee.")).toBeTruthy();

    // Token must stay in memory, never in Web Storage
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    // initData sent only to /api/miniapp/auth/session
    const authCalls = calls.filter((c) => c.path === "/api/miniapp/auth/session");
    expect(authCalls).toHaveLength(1);
    const otherCalls = calls.filter((c) => c.path !== "/api/miniapp/auth/session");
    expect(otherCalls.every((c) => c.auth === "Bearer signed-app-token-xyz")).toBe(true);
  });

  it("approves a pending draft from Home and hides Pending Replies once resolved", async () => {
    const { client, calls } = createMockApiHarness();
    render(<App apiClient={client} initDataOverride="valid-init-data" />);

    const approveBtn = await screen.findByRole("button", { name: "Approve & Send" });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(screen.queryByText("Pending Replies (1)")).toBeNull();
    });

    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.path === "/api/miniapp/drafts/55555555-5555-4555-8555-555555555555/approve"
      )
    ).toBe(true);
  });

  it("creates a new-conversation Wingman Brief with manual-opener guidance", async () => {
    const { client, calls } = createMockApiHarness({ drafts: [] });
    render(<App apiClient={client} initDataOverride="valid-init-data" />);

    fireEvent.click(await screen.findByRole("button", { name: "Prepare Conversation" }));

    expect(
      screen.getByText(/send your opening message manually in Telegram/i)
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Goal"), {
      target: { value: "Plan a coffee date" }
    });
    fireEvent.change(screen.getByLabelText("Desired Style"), {
      target: { value: "Warm and teasing" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Save & Prepare" }));

    expect(await screen.findByText("Prepared brief ready")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/miniapp/briefs")).toBe(true);
  });

  it("navigates Conversations -> Contact Detail -> Take Over Manually & Edit Contact Brief", async () => {
    const { client, calls } = createMockApiHarness({ drafts: [] });
    render(<App apiClient={client} initDataOverride="valid-init-data" />);

    fireEvent.click(await screen.findByRole("tab", { name: "Conversations" }));
    fireEvent.click(await screen.findByText("Maya (@maya)"));

    expect(await screen.findByText("AI Active")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Take Over Manually" }));

    expect(await screen.findByText("Manual Takeover")).toBeTruthy();
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.path === "/api/miniapp/contacts/33333333-3333-4333-8333-333333333333/takeover"
      )
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Add Brief" }));
    fireEvent.change(screen.getByLabelText("Goal"), {
      target: { value: "Keep banter light" }
    });
    fireEvent.change(screen.getByLabelText("Desired Style"), {
      target: { value: "Playful" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Brief" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === "PUT" &&
            c.path === "/api/miniapp/contacts/33333333-3333-4333-8333-333333333333/brief"
        )
      ).toBe(true);
    });
  });

  it("updates Reply Mode and Profile in Settings and handles disconnected Telegram state", async () => {
    const { client, calls } = createMockApiHarness({ connected: false, drafts: [] });
    render(<App apiClient={client} initDataOverride="valid-init-data" />);

    expect(await screen.findByText("Not Connected")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Conversations" }));
    expect(await screen.findByText("Telegram Business Required")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "AUTO" }));
    expect(await screen.findByText("AUTO mode enabled.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Preferred Name"), {
      target: { value: "Sam" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Profile" }));
    expect(await screen.findByText("Your profile was saved.")).toBeTruthy();

    expect(calls.some((c) => c.method === "PATCH" && c.path === "/api/miniapp/settings")).toBe(
      true
    );
    expect(calls.some((c) => c.method === "PUT" && c.path === "/api/miniapp/profile")).toBe(true);
  });

  it("handles expired session gracefully", async () => {
    const { client } = createMockApiHarness({ expireOnBootstrap: true });
    render(<App apiClient={client} initDataOverride="valid-init-data" />);

    expect(await screen.findByText("Session Expired")).toBeTruthy();
    expect(client.hasToken()).toBe(false);
  });

  it("guides a brand-new user through consent, profile skip, reply mode, connection verify, and completion", async () => {
    const harness = createMockApiHarness({
      initialScope: "onboarding",
      setupConnectionReady: false,
      drafts: []
    });
    render(<App apiClient={harness.client} initDataOverride="new-user-init" />);

    // Step 1: Welcome & Consent
    expect(await screen.findByText("Meet your personal AI wingman")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "I Agree & Continue" }));

    // Step 2: Optional Profile (skip)
    expect(await screen.findByText("How do you sound?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));

    // Step 3: Reply Mode (Review First default)
    expect(await screen.findByText("Choose how Qoqer replies")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    // Step 4: Telegram Business connection walkthrough
    expect(await screen.findByText("Connect Telegram Business")).toBeTruthy();
    expect(screen.getAllByText("@QoqerRizzBizBot").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.queryByRole("button", { name: "Complete Setup" })
    ).toBeNull();
  });

  it("restores returning setup user when connection is ready and upgrades to app on completion", async () => {
    const harness = createMockApiHarness({
      initialScope: "setup",
      setupConnectionReady: true,
      drafts: []
    });
    render(<App apiClient={harness.client} initDataOverride="returning-setup-init" />);

    // Resumes directly at Step 4 with verified connection
    expect(await screen.findByText("Connect Telegram Business")).toBeTruthy();
    expect(screen.getByText("Telegram Business connected.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Complete Setup" }));

    // Step 5: Optional first brief -> Skip to Home
    expect(await screen.findByText(/You're all set!/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip to Home" }));

    expect(await screen.findByText("Prepare a Conversation")).toBeTruthy();
    expect(
      harness.calls.some(
        (c) =>
          c.path === "/api/miniapp/bootstrap" &&
          c.auth === "Bearer signed-app-token-xyz"
      )
    ).toBe(true);
  });
});

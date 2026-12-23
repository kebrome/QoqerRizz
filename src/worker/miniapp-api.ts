import { z } from "zod";
import {
  MiniAppHttpError,
  type MiniAppService
} from "../application/miniapp-service.js";
import {
  verifyMiniAppSessionToken,
  type MiniAppSessionScope,
  type MiniAppTokenTgUser
} from "./miniapp-auth.js";

const MAX_JSON_BODY_BYTES = 32 * 1024;
const uuidSchema = z.string().uuid();

const authSessionBodySchema = z
  .object({
    initData: z.string().min(1).max(8192)
  })
  .strict();

const editApproveBodySchema = z
  .object({
    editedText: z.string().trim().min(1).max(4096)
  })
  .strict();

const briefBodySchema = z
  .object({
    goal: z.string().trim().min(1).max(240),
    desiredStyle: z.string().trim().min(1).max(240),
    backgroundContext: z.string().trim().max(600).default(""),
    boundaries: z.string().trim().max(300).default("")
  })
  .strict();

const settingsPatchBodySchema = z
  .object({
    replyMode: z.enum(["AUTO", "APPROVAL"]).optional(),
    defaultNewContactTone: z.string().trim().min(1).max(60).optional(),
    burstWindowSec: z.number().int().min(1).max(60).optional(),
    maxWaitSec: z.number().int().min(5).max(120).optional(),
    autoPauseOnOwnerReplyMin: z.number().int().min(0).max(1440).optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one setting field must be provided."
  });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ error: { code, message } }, status);
}

async function readJsonBody(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new MiniAppHttpError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Content-Type must be application/json."
    );
  }

  const rawText = await request.text();
  const byteLength = new TextEncoder().encode(rawText).byteLength;
  if (byteLength > MAX_JSON_BODY_BYTES) {
    throw new MiniAppHttpError(
      413,
      "PAYLOAD_TOO_LARGE",
      "Request payload exceeds maximum allowed size."
    );
  }

  if (!rawText.trim()) {
    throw new MiniAppHttpError(400, "INVALID_JSON", "Request body is required.");
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new MiniAppHttpError(400, "INVALID_JSON", "Malformed JSON payload.");
  }
}

function parseUuidParam(rawId: string | undefined, label: string): string {
  const parsed = uuidSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new MiniAppHttpError(
      400,
      "VALIDATION_ERROR",
      `Invalid ${label} identifier.`
    );
  }
  return parsed.data;
}

function parseLimitParam(url: URL, fallback = 25): number {
  const raw = url.searchParams.get("limit");
  if (raw === null) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 25) {
    throw new MiniAppHttpError(
      400,
      "VALIDATION_ERROR",
      "limit must be an integer between 1 and 25."
    );
  }
  return num;
}

function parseSchema<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new MiniAppHttpError(
      400,
      "VALIDATION_ERROR",
      "Invalid request payload."
    );
  }
  return parsed.data;
}

interface AuthenticatedMiniAppSession {
  ownerId: string;
  scope: MiniAppSessionScope;
  tgUser?: MiniAppTokenTgUser | undefined;
}

async function authenticateBearerRequest(
  request: Request,
  miniAppSessionSecret?: string
): Promise<AuthenticatedMiniAppSession> {
  if (!miniAppSessionSecret) {
    throw new MiniAppHttpError(
      503,
      "SERVICE_UNAVAILABLE",
      "Mini App authentication is not configured."
    );
  }

  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    throw new MiniAppHttpError(
      401,
      "UNAUTHORIZED",
      "Missing authorization token."
    );
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) {
    throw new MiniAppHttpError(
      401,
      "UNAUTHORIZED",
      "Invalid authorization header."
    );
  }

  const verified = await verifyMiniAppSessionToken({
    token: match[1]!,
    secret: miniAppSessionSecret
  });
  if (!verified.ok) {
    throw new MiniAppHttpError(
      401,
      "UNAUTHORIZED",
      "Invalid or expired session token."
    );
  }

  return {
    ownerId: verified.ownerId,
    scope: verified.scope,
    ...(verified.tgUser ? { tgUser: verified.tgUser } : {})
  };
}

function requireScope(
  actualScope: MiniAppSessionScope,
  allowedScopes: readonly MiniAppSessionScope[]
): void {
  if (allowedScopes.includes(actualScope)) {
    return;
  }
  if (actualScope === "onboarding") {
    throw new MiniAppHttpError(
      403,
      "CONSENT_REQUIRED",
      "Please accept terms first."
    );
  }
  if (actualScope === "setup") {
    throw new MiniAppHttpError(
      403,
      "ONBOARDING_INCOMPLETE",
      "Please finish onboarding setup first."
    );
  }
  throw new MiniAppHttpError(
    403,
    "FORBIDDEN",
    "This action is not available for your current session."
  );
}

function buildSettingsPatchFromBody(
  body: z.infer<typeof settingsPatchBodySchema>
) {
  const patch: Parameters<
    MiniAppService["updateSettings"]
  >[1] = {};
  if (body.replyMode !== undefined) patch.replyMode = body.replyMode;
  if (body.defaultNewContactTone !== undefined) {
    patch.defaultNewContactTone = body.defaultNewContactTone;
  }
  if (body.burstWindowSec !== undefined) {
    patch.burstWindowSec = body.burstWindowSec;
  }
  if (body.maxWaitSec !== undefined) patch.maxWaitSec = body.maxWaitSec;
  if (body.autoPauseOnOwnerReplyMin !== undefined) {
    patch.autoPauseOnOwnerReplyMin = body.autoPauseOnOwnerReplyMin;
  }
  return patch;
}

export async function handleMiniAppApiRequest(input: {
  request: Request;
  url: URL;
  miniAppService: MiniAppService;
  miniAppSessionSecret?: string | undefined;
}): Promise<Response> {
  const { request, url, miniAppService, miniAppSessionSecret } = input;
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  try {
    if (method === "POST" && pathname === "/api/miniapp/auth/session") {
      const body = parseSchema(
        authSessionBodySchema,
        await readJsonBody(request)
      );
      const session = await miniAppService.createSessionFromInitData(
        body.initData
      );
      return jsonResponse(session, 200);
    }

    const auth = await authenticateBearerRequest(
      request,
      miniAppSessionSecret
    );
    const { ownerId, scope } = auth;

    if (method === "POST" && pathname === "/api/miniapp/onboarding/consent") {
      requireScope(scope, ["onboarding", "setup", "app"]);
      return jsonResponse(await miniAppService.acceptOnboardingConsent(auth));
    }

    if (method === "GET" && pathname === "/api/miniapp/onboarding/state") {
      requireScope(scope, ["setup", "app"]);
      return jsonResponse(await miniAppService.getOnboardingState(ownerId));
    }

    if (method === "PUT" && pathname === "/api/miniapp/onboarding/profile") {
      requireScope(scope, ["setup"]);
      const rawBody = await readJsonBody(request);
      if (
        typeof rawBody !== "object" ||
        rawBody === null ||
        Array.isArray(rawBody)
      ) {
        throw new MiniAppHttpError(
          400,
          "VALIDATION_ERROR",
          "Profile payload must be a JSON object."
        );
      }
      return jsonResponse(
        await miniAppService.updateOnboardingProfile(ownerId, rawBody)
      );
    }

    if (method === "PATCH" && pathname === "/api/miniapp/onboarding/settings") {
      requireScope(scope, ["setup"]);
      const body = parseSchema(
        settingsPatchBodySchema,
        await readJsonBody(request)
      );
      return jsonResponse(
        await miniAppService.updateOnboardingSettings(
          ownerId,
          buildSettingsPatchFromBody(body)
        )
      );
    }

    if (
      method === "GET" &&
      pathname === "/api/miniapp/onboarding/connection-guide"
    ) {
      requireScope(scope, ["setup", "app"]);
      return jsonResponse(
        await miniAppService.getOnboardingConnectionGuide(ownerId)
      );
    }

    if (method === "POST" && pathname === "/api/miniapp/onboarding/complete") {
      requireScope(scope, ["setup", "app"]);
      return jsonResponse(await miniAppService.completeOnboarding(ownerId));
    }

    requireScope(scope, ["app"]);

    if (method === "GET" && pathname === "/api/miniapp/bootstrap") {
      return jsonResponse(await miniAppService.getBootstrap(ownerId));
    }

    if (method === "GET" && pathname === "/api/miniapp/contacts") {
      const limit = parseLimitParam(url);
      return jsonResponse(await miniAppService.listContacts(ownerId, limit));
    }

    const contactMatch = /^\/api\/miniapp\/contacts\/([^/]+)$/.exec(pathname);
    if (method === "GET" && contactMatch) {
      const contactId = parseUuidParam(contactMatch[1], "contact");
      return jsonResponse(
        await miniAppService.getContactDetail(ownerId, contactId)
      );
    }

    const takeoverMatch = /^\/api\/miniapp\/contacts\/([^/]+)\/takeover$/.exec(
      pathname
    );
    if (method === "POST" && takeoverMatch) {
      const contactId = parseUuidParam(takeoverMatch[1], "contact");
      return jsonResponse(
        await miniAppService.takeoverContact(ownerId, contactId)
      );
    }

    const resumeMatch = /^\/api\/miniapp\/contacts\/([^/]+)\/resume$/.exec(
      pathname
    );
    if (method === "POST" && resumeMatch) {
      const contactId = parseUuidParam(resumeMatch[1], "contact");
      return jsonResponse(
        await miniAppService.resumeContact(ownerId, contactId)
      );
    }

    const contactBriefMatch = /^\/api\/miniapp\/contacts\/([^/]+)\/brief$/.exec(
      pathname
    );
    if ((method === "PUT" || method === "POST") && contactBriefMatch) {
      const contactId = parseUuidParam(contactBriefMatch[1], "contact");
      const body = parseSchema(briefBodySchema, await readJsonBody(request));
      return jsonResponse(
        await miniAppService.upsertContactBrief(ownerId, contactId, {
          goal: body.goal,
          desiredStyle: body.desiredStyle,
          backgroundContext: body.backgroundContext ?? "",
          boundaries: body.boundaries ?? ""
        })
      );
    }

    if (method === "GET" && pathname === "/api/miniapp/drafts") {
      const limit = parseLimitParam(url);
      return jsonResponse(await miniAppService.listDrafts(ownerId, limit));
    }

    const draftMatch = /^\/api\/miniapp\/drafts\/([^/]+)$/.exec(pathname);
    if (method === "GET" && draftMatch) {
      const draftId = parseUuidParam(draftMatch[1], "draft");
      return jsonResponse(await miniAppService.getDraftDetail(ownerId, draftId));
    }

    const approveMatch = /^\/api\/miniapp\/drafts\/([^/]+)\/approve$/.exec(
      pathname
    );
    if (method === "POST" && approveMatch) {
      const draftId = parseUuidParam(approveMatch[1], "draft");
      return jsonResponse(await miniAppService.approveDraft(ownerId, draftId));
    }

    const editApproveMatch =
      /^\/api\/miniapp\/drafts\/([^/]+)\/edit-approve$/.exec(pathname);
    if (method === "POST" && editApproveMatch) {
      const draftId = parseUuidParam(editApproveMatch[1], "draft");
      const body = parseSchema(
        editApproveBodySchema,
        await readJsonBody(request)
      );
      return jsonResponse(
        await miniAppService.editAndApproveDraft(
          ownerId,
          draftId,
          body.editedText
        )
      );
    }

    const rejectMatch = /^\/api\/miniapp\/drafts\/([^/]+)\/reject$/.exec(
      pathname
    );
    if (method === "POST" && rejectMatch) {
      const draftId = parseUuidParam(rejectMatch[1], "draft");
      return jsonResponse(await miniAppService.rejectDraft(ownerId, draftId));
    }

    if (method === "POST" && pathname === "/api/miniapp/briefs") {
      const body = parseSchema(briefBodySchema, await readJsonBody(request));
      return jsonResponse(
        await miniAppService.createArmedBrief(ownerId, {
          goal: body.goal,
          desiredStyle: body.desiredStyle,
          backgroundContext: body.backgroundContext ?? "",
          boundaries: body.boundaries ?? ""
        }),
        201
      );
    }

    const cancelBriefMatch = /^\/api\/miniapp\/briefs\/([^/]+)\/cancel$/.exec(
      pathname
    );
    if (method === "POST" && cancelBriefMatch) {
      const briefId = parseUuidParam(cancelBriefMatch[1], "brief");
      return jsonResponse(await miniAppService.cancelBrief(ownerId, briefId));
    }

    const deleteBriefMatch = /^\/api\/miniapp\/briefs\/([^/]+)$/.exec(
      pathname
    );
    if (method === "DELETE" && deleteBriefMatch) {
      const briefId = parseUuidParam(deleteBriefMatch[1], "brief");
      return jsonResponse(await miniAppService.cancelBrief(ownerId, briefId));
    }

    if (method === "GET" && pathname === "/api/miniapp/settings") {
      return jsonResponse(await miniAppService.getSettings(ownerId));
    }

    if (method === "PATCH" && pathname === "/api/miniapp/settings") {
      const body = parseSchema(
        settingsPatchBodySchema,
        await readJsonBody(request)
      );
      return jsonResponse(
        await miniAppService.updateSettings(
          ownerId,
          buildSettingsPatchFromBody(body)
        )
      );
    }

    if (method === "GET" && pathname === "/api/miniapp/profile") {
      return jsonResponse(await miniAppService.getProfile(ownerId));
    }

    if (method === "PUT" && pathname === "/api/miniapp/profile") {
      const rawBody = await readJsonBody(request);
      if (
        typeof rawBody !== "object" ||
        rawBody === null ||
        Array.isArray(rawBody)
      ) {
        throw new MiniAppHttpError(
          400,
          "VALIDATION_ERROR",
          "Profile payload must be a JSON object."
        );
      }
      return jsonResponse(await miniAppService.updateProfile(ownerId, rawBody));
    }

    return errorResponse(404, "NOT_FOUND", "Endpoint not found.");
  } catch (error) {
    if (error instanceof MiniAppHttpError) {
      return errorResponse(error.status, error.code, error.message);
    }
    return errorResponse(
      500,
      "INTERNAL_ERROR",
      "An unexpected error occurred."
    );
  }
}

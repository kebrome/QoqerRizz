import { DEFAULT_TIMING } from "../config/defaults.js";
import {
  AiProviderError,
  type AiGenerateStructuredRequest,
  type AiGenerateTextRequest,
  type AiProvider
} from "../ports/ai-provider.js";

export interface GeminiAiProviderConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  defaultTimeoutMs?: number;
  maxRetries?: number;
  fetchFn?: typeof fetch;
}

interface GeminiCandidatePart {
  text?: string;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiCandidatePart[];
    };
    finishReason?: string;
  }>;
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

export class GeminiAiProvider implements AiProvider {
  readonly providerName = "gemini";
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: GeminiAiProviderConfig) {
    if (!config.apiKey) {
      throw new Error("GeminiAiProvider requires a non-empty apiKey");
    }
    this.model = config.model ?? "gemini-3.5-flash-lite";
    this.baseUrl =
      config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta";
    this.defaultTimeoutMs =
      config.defaultTimeoutMs ?? DEFAULT_TIMING.aiPerCallTimeoutMs;
    this.maxRetries = config.maxRetries ?? 1;
    this.fetchFn =
      config.fetchFn ?? ((...args) => globalThis.fetch(...args));
  }

  async generateStructured<T>(
    request: AiGenerateStructuredRequest<T>
  ): Promise<T> {
    const apiStart = performance.now();
    const rawText = await this.callWithRetry({
      systemInstruction: request.systemInstruction,
      prompt: request.prompt,
      responseMimeType: "application/json",
      ...(request.responseSchema !== undefined
        ? { responseSchema: request.responseSchema }
        : {}),
      ...(request.temperature !== undefined
        ? { temperature: request.temperature }
        : {}),
      ...(request.timeoutMs !== undefined
        ? { timeoutMs: request.timeoutMs }
        : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {})
    });
    const geminiApiMs = Math.round(performance.now() - apiStart);

    const validationStart = performance.now();
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new AiProviderError(
        "INVALID_OUTPUT",
        false,
        "Gemini returned malformed JSON for structured output"
      );
    }

    const validated = request.schema.safeParse(parsedJson);
    const zodValidationMs = Math.round(performance.now() - validationStart);

    console.info(
      JSON.stringify({
        stage: "gemini_structured_timing",
        model: this.model,
        geminiApiMs,
        zodValidationMs,
        valid: validated.success
      })
    );

    if (!validated.success) {
      throw new AiProviderError(
        "INVALID_OUTPUT",
        false,
        `Gemini structured output failed schema validation: ${validated.error.message}`
      );
    }

    return validated.data;
  }

  async generateText(request: AiGenerateTextRequest): Promise<string> {
    const rawText = await this.callWithRetry({
      systemInstruction: request.systemInstruction,
      prompt: request.prompt,
      responseMimeType: "text/plain",
      ...(request.temperature !== undefined
        ? { temperature: request.temperature }
        : {}),
      ...(request.timeoutMs !== undefined
        ? { timeoutMs: request.timeoutMs }
        : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {})
    });

    const trimmed = rawText.trim();
    if (!trimmed) {
      throw new AiProviderError(
        "INVALID_OUTPUT",
        false,
        "Gemini returned empty text output"
      );
    }
    return trimmed;
  }

  private async callWithRetry(params: {
    systemInstruction: string;
    prompt: string;
    responseMimeType: "application/json" | "text/plain";
    responseSchema?: Record<string, unknown>;
    temperature?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const totalTimeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    const startedAt = Date.now();
    let attempt = 0;

    while (true) {
      const elapsed = Date.now() - startedAt;
      const remainingMs = totalTimeoutMs - elapsed;
      if (remainingMs <= 0 || params.signal?.aborted) {
        throw new AiProviderError(
          "TIMEOUT",
          true,
          "Gemini request aborted or exceeded timeout budget"
        );
      }

      try {
        return await this.callOnce({
          ...params,
          attemptTimeoutMs: remainingMs
        });
      } catch (error) {
        const aiErr =
          error instanceof AiProviderError
            ? error
            : new AiProviderError(
                "TRANSIENT",
                true,
                error instanceof Error ? error.message : "Unknown Gemini error"
              );

        if (!aiErr.retryable || attempt >= this.maxRetries) {
          throw aiErr;
        }

        const backoffMs = Math.min(250 * (attempt + 1), 1_000);
        if (Date.now() - startedAt + backoffMs >= totalTimeoutMs) {
          throw aiErr;
        }

        attempt += 1;
        await sleepWithAbort(backoffMs, params.signal);
      }
    }
  }

  private async callOnce(params: {
    systemInstruction: string;
    prompt: string;
    responseMimeType: "application/json" | "text/plain";
    responseSchema?: Record<string, unknown>;
    temperature?: number;
    attemptTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException("Gemini call timed out", "TimeoutError"));
    }, params.attemptTimeoutMs);

    const onExternalAbort = () => {
      controller.abort(params.signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };

    if (params.signal) {
      if (params.signal.aborted) {
        clearTimeout(timer);
        throw new AiProviderError("TIMEOUT", true, "Gemini request aborted by caller");
      }
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`;

    try {
      const response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.config.apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: params.systemInstruction }]
          },
          contents: [
            {
              role: "user",
              parts: [{ text: params.prompt }]
            }
          ],
          generationConfig: {
            responseMimeType: params.responseMimeType,
            ...(params.responseSchema !== undefined
              ? { responseSchema: params.responseSchema }
              : {}),
            ...(params.temperature !== undefined
              ? { temperature: params.temperature }
              : {})
          }
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        if (response.status === 429) {
          throw new AiProviderError(
            "RATE_LIMIT",
            true,
            `Gemini rate limited (429): ${bodyText.slice(0, 200)}`,
            429
          );
        }
        if (response.status >= 500) {
          throw new AiProviderError(
            "TRANSIENT",
            true,
            `Gemini server error (${response.status}): ${bodyText.slice(0, 200)}`,
            response.status
          );
        }
        throw new AiProviderError(
          "PERMANENT",
          false,
          `Gemini rejected request (${response.status}): ${bodyText.slice(0, 200)}`,
          response.status
        );
      }

      const data = (await response.json()) as GeminiGenerateContentResponse;
      const text = data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim();

      if (!text) {
        throw new AiProviderError(
          "INVALID_OUTPUT",
          false,
          "Gemini response contained no candidate text"
        );
      }

      return text;
    } catch (error) {
      if (error instanceof AiProviderError) {
        throw error;
      }
      if (
        error instanceof DOMException &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        throw new AiProviderError("TIMEOUT", true, "Gemini request timed out or aborted");
      }
      if (controller.signal.aborted) {
        throw new AiProviderError("TIMEOUT", true, "Gemini request timed out or aborted");
      }
      throw new AiProviderError(
        "TRANSIENT",
        true,
        error instanceof Error ? error.message : "Gemini network error"
      );
    } finally {
      clearTimeout(timer);
      if (params.signal) {
        params.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiProviderError("TIMEOUT", true, "Aborted during retry backoff"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiProviderError("TIMEOUT", true, "Aborted during retry backoff"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

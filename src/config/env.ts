import { z } from "zod";

const booleanStringSchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

const positiveIntStringSchema = z
  .string()
  .regex(/^\d+$/, "Expected a positive integer string")
  .transform((value) => Number.parseInt(value, 10))
  .refine((value) => Number.isSafeInteger(value) && value > 0, {
    message: "Expected a positive safe integer"
  });

export const workerEnvSchema = z
  .object({
    APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
    SYNTHETIC_DATA_ONLY: booleanStringSchema.default("true"),
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

    CONFIG_BOT_TOKEN: z.string().min(1, "CONFIG_BOT_TOKEN is required"),
    CONFIG_BOT_WEBHOOK_SECRET: z.string().min(16, "CONFIG_BOT_WEBHOOK_SECRET must be >= 16 chars"),
    CONFIG_BOT_INFO_JSON: z.string().optional(),

    BUSINESS_BOT_TOKEN: z.string().min(1, "BUSINESS_BOT_TOKEN is required"),
    BUSINESS_BOT_WEBHOOK_SECRET: z.string().min(16, "BUSINESS_BOT_WEBHOOK_SECRET must be >= 16 chars"),
    BUSINESS_BOT_ID: positiveIntStringSchema,
    BUSINESS_BOT_INFO_JSON: z.string().optional(),

    AI_PROVIDER: z.enum(["gemini", "mock"]).default("gemini"),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().default("gemini-2.5-flash")
  })
  .superRefine((env, ctx) => {
    if (env.AI_PROVIDER === "gemini" && !env.GEMINI_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["GEMINI_API_KEY"],
        message: "GEMINI_API_KEY is required when AI_PROVIDER=gemini"
      });
    }

    if (env.APP_ENV === "production" && env.SYNTHETIC_DATA_ONLY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SYNTHETIC_DATA_ONLY"],
        message: "Production environment cannot run with SYNTHETIC_DATA_ONLY=true"
      });
    }
  });

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function parseWorkerEnv(raw: Record<string, unknown>): WorkerEnv {
  return workerEnvSchema.parse(raw);
}

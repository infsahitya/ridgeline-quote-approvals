import path from "node:path";
import { DateTime } from "luxon";
import { z } from "zod";
import { isoDateTime } from "./types/common.js";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATA_DIR: z.string().min(1).default("data"),
  RULES_FILE: z.string().min(1).default("config/business_rules.json"),
  STOCK_API_URL: z.url().default("http://localhost:8080"),
  STOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
  STOCK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  STOCK_BACKOFF_MS: z.coerce.number().int().nonnegative().default(500),
  FIXED_NOW: z.union([z.literal(""), isoDateTime]).optional(),
});

export const BUSINESS_TIME_ZONE = "America/Chicago";

export type Clock = () => DateTime;

export interface Config {
  port: number;
  sourceDir: string;
  referenceDir: string;
  storeDir: string;
  dataDir: string;
  rulesFile: string;
  now: Clock;
  stock: { baseUrl: string; timeoutMs: number; maxAttempts: number; backoffMs: number };
}

export function dataPaths(dataDir: string) {
  return {
    sourceDir: path.resolve(dataDir, "reporting_db"),
    referenceDir: path.resolve(dataDir, "reference"),
    storeDir: path.resolve(dataDir, "store"),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.parse(env);
  const { PORT, DATA_DIR, RULES_FILE, FIXED_NOW } = parsed;
  return {
    port: PORT,
    ...dataPaths(DATA_DIR),
    dataDir: path.resolve(DATA_DIR),
    rulesFile: path.resolve(RULES_FILE),
    stock: {
      baseUrl: parsed.STOCK_API_URL,
      timeoutMs: parsed.STOCK_TIMEOUT_MS,
      maxAttempts: parsed.STOCK_MAX_ATTEMPTS,
      backoffMs: parsed.STOCK_BACKOFF_MS,
    },
    now: () =>
      (FIXED_NOW ? DateTime.fromISO(FIXED_NOW) : DateTime.now()).setZone(BUSINESS_TIME_ZONE),
  };
}

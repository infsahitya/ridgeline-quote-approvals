import path from "node:path";
import { DateTime } from "luxon";
import { z } from "zod";
import { isoDateTime } from "./types/common.js";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  DATA_DIR: z.string().min(1).default("data"),
  FIXED_NOW: z.union([z.literal(""), isoDateTime]).optional(),
});

export const BUSINESS_TIME_ZONE = "America/Chicago";

export type Clock = () => DateTime;

export interface Config {
  port: number;
  sourceDir: string;
  referenceDir: string;
  storeDir: string;
  now: Clock;
}

export function dataPaths(dataDir: string) {
  return {
    sourceDir: path.resolve(dataDir, "reporting_db"),
    referenceDir: path.resolve(dataDir, "reference"),
    storeDir: path.resolve(dataDir, "store"),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { PORT, DATA_DIR, FIXED_NOW } = envSchema.parse(env);
  return {
    port: PORT,
    ...dataPaths(DATA_DIR),
    now: () =>
      (FIXED_NOW ? DateTime.fromISO(FIXED_NOW) : DateTime.now()).setZone(BUSINESS_TIME_ZONE),
  };
}

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { z } from "zod";

export function readJson<T>(file: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (cause) {
    throw new Error(`Cannot load ${file}. Has \`npm run seed\` been run?`, { cause });
  }
}

/** Write to a temp file, then rename, so a crash cannot leave a half-written file. */
export function writeFileAtomic(file: string, content: string | Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// Checks a seal file in the caller's own process. It never opens a socket, and needs no daemon, server or agent,
// so a third party with nothing but this code, the file and a seal key id gets the same answer.
import { readFileSync } from "node:fs";
import { isHostedMode } from "./hosted.ts";
import { checkSealRecord, describeSeal, sealSummary } from "./protocol/seal.ts";

export const MAX_INLINE_JSON_BYTES = 2 * 1024 * 1024;

function refused(fault: string, message: string): Record<string, unknown> {
  return { ok: false, fault, message };
}

export interface ReadFileOptions {
  allowFile?: boolean;
  maxJsonBytes?: number;
}

export type FileToCheck = { raw: unknown; sealKeyId: Uint8Array; refused?: undefined } | { refused: Record<string, unknown> };

export function readFileToCheck(params: Record<string, unknown>, options?: ReadFileOptions): FileToCheck {
  const file = params["file"];
  const json = params["json"];
  const sealKey = params["seal_key"];
  if (typeof sealKey !== "string" || !/^[0-9a-fA-F]{64}$/.test(sealKey)) return { refused: refused("bad_seal_key", "seal_key must be the seal key's id, 64 hex characters") };
  const hasFile = file !== undefined;
  const hasJson = json !== undefined;
  if (hasFile && (isHostedMode() || options?.allowFile === false)) {
    return { refused: refused("bad_argument", "Reading files from disk with file is not allowed here. Pass inline json instead.") };
  }
  if (hasFile === hasJson) return { refused: refused("bad_argument", "Provide either file or json, not both and not neither.") };
  if (hasJson) {
    if (typeof json !== "string") return { refused: refused("unreadable_json", "json must be a JSON string") };
    const maxBytes = options?.maxJsonBytes ?? MAX_INLINE_JSON_BYTES;
    if (Buffer.byteLength(json, "utf8") > maxBytes) {
      return { refused: refused("bad_argument", `json exceeds the ${maxBytes} byte limit`) };
    }
    try {
      return { raw: JSON.parse(json), sealKeyId: new Uint8Array(Buffer.from(sealKey, "hex")) };
    } catch (err: unknown) {
      return { refused: refused("unreadable_json", `json can't be parsed as JSON: ${err instanceof Error ? err.message : String(err)}`) };
    }
  }
  if (typeof file !== "string") return { refused: refused("unreadable_file", "file must be a path") };
  try {
    return { raw: JSON.parse(readFileSync(file, "utf8")), sealKeyId: new Uint8Array(Buffer.from(sealKey, "hex")) };
  } catch (err: unknown) {
    return { refused: refused("unreadable_file", `${file} can't be read as JSON: ${err instanceof Error ? err.message : String(err)}`) };
  }
}

export async function verifySeal(params: Record<string, unknown>, options?: ReadFileOptions): Promise<Record<string, unknown>> {
  const input = readFileToCheck(params, options);
  if (input.refused) return input.refused;
  const check = await checkSealRecord(input.raw, input.sealKeyId);
  if (!check.ok) return refused(check.fault, check.message);
  return { ok: true, ...sealSummary(check.record), statement: describeSeal(check.record) };
}

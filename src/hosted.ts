// Read-only hosted environment detection. Driven strictly by process environment variables
// and never settable by an agent or daemon setting.
export const DEFAULT_PORTAL_URL = "https://trust.celloprotocol.com";

export function isHostedMode(): boolean {
  return process.env["CELLO_HOSTED"] === "1";
}

function containsControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const cp = value.charCodeAt(i);
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}

export function hostedPortalUrl(): string {
  const envVal = process.env["CELLO_PORTAL_URL"];
  if (envVal === undefined || containsControlChar(envVal)) return DEFAULT_PORTAL_URL;
  const raw = envVal.trim();
  if (raw.length === 0) return DEFAULT_PORTAL_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return DEFAULT_PORTAL_URL;
  }
  if (parsed.username !== "" || parsed.password !== "") return DEFAULT_PORTAL_URL;
  const isLocalHttp = parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !isLocalHttp) return DEFAULT_PORTAL_URL;
  return parsed.toString().replace(/\/+$/, "");
}

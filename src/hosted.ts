// Read-only hosted environment detection. Driven strictly by process environment variables
// and never settable by an agent or daemon setting.
export const DEFAULT_PORTAL_URL = "https://trust.celloprotocol.com";

export function isHostedMode(): boolean {
  return process.env["CELLO_HOSTED"] === "1";
}

export function hostedPortalUrl(): string {
  const raw = process.env["CELLO_PORTAL_URL"]?.trim();
  const url = raw && raw.length > 0 ? raw : DEFAULT_PORTAL_URL;
  return url.replace(/\/+$/, "");
}

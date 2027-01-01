// Standard protocol version/OS headers sent on release manifest fetches and daemon server connections.
// Opt out completely with CELLO_NO_VERSION_HEADER=1.
import type { UpdateChannel } from "../updater/release-manifest.ts";

export function isVersionHeaderDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["CELLO_NO_VERSION_HEADER"] === "1";
}

export function manifestUserAgent(
  version: string,
  channel: UpdateChannel,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  if (isVersionHeaderDisabled(env)) return undefined;
  return `cello-cli/${version} (${platform}; ${arch}; ${channel})`;
}

export function serverConnectionHeaders(
  version: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Record<string, string> {
  if (isVersionHeaderDisabled(env)) return {};
  return {
    "X-Cello-Version": version,
    "X-Cello-OS": platform,
  };
}

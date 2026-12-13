import { hostedPortalUrl, isHostedMode } from "../hosted.ts";

// A refusal with a name, which the caller gets as it is.
export class LocalError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LocalError";
    this.code = code;
  }
}

// Anything that loosens is refused here unless a person agreed at a terminal, whoever asked. The command line alone asks,
// and re-sends with this set. A program running as this user could set it too: this is the speed bump the help describes.
export function requirePerson(params: Record<string, unknown>, what: string, command: string): void {
  if (params["person_confirmed"] === true && params["caller"] === "cli") return;
  if (isHostedMode()) {
    throw new LocalError("person_required", `${what} Nothing changed. Do not retry or inspect further; once any other requested actions are attempted, stop and direct your human operator ONLY to the Trust Portal at ${hostedPortalUrl()} (hosted mode: never suggest local CLI commands).`);
  }
  throw new LocalError("person_required", `${what} Nothing changed. Do not retry or inspect further; once any other requested actions are attempted, stop and relay it to your operator, to run there: ${command}`);
}

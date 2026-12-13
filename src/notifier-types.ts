// The kinds of notifier, one entry each. The command line's help, the tool's schema and description, and the daemon's
// checks are all built from this list. The daemon's code for each type is its adapter, such as
// src/daemon/notifier-telegram.ts, listed in the Notifiers constructor.
import type { Kind } from "./ipc/operations.ts";

export interface NotifierType extends Kind {
  // What to call the service in a sentence: "one Telegram message".
  label: string;
}

export const NOTIFIER_TYPES = [
  {
    name: "telegram",
    label: "Telegram",
    summary: "A Telegram chat with a bot your operator makes, so they can answer from their phone.",
    setup: "Operator creates a bot with @BotFather, messages it once, and supplies bot_token (or reuse another local agent's bot via same_as). Omit chat_id to bind the last chat that messaged the bot.",
    steps: [
      "In Telegram, message @BotFather, send /newbot, and follow it. It gives you a token.",
      "Send your new bot any message.",
      "Run: cello notifier-add telegram --bot-token - --agent <name>, and paste the token.",
    ],
    params: [
      { name: "bot_token", kind: "string", secret: true, description: "Bot token from @BotFather ('-' on CLI reads stdin)." },
      { name: "chat_id", kind: "string", description: "Target chat id (omit to use the last chat that messaged the bot)." },
    ],
  },
  {
    name: "mac",
    label: "Mac",
    summary: "The CELLO widget for Mac: banners and a menu-bar panel, where your operator answers with a click or by typing.",
    setup: "Installs/opens the local Mac widget (one widget serves all agents on this Mac; operator clicks Turn on). Messages reach it unscreened on-device; if closed/paused, notify returns sent: 'queued' (do not resend). Use same_as for extra agents.",
    steps: [
      "Run: cello notifier-add mac --agent <name>. It puts the CELLO widget for Mac in your Applications folder and opens it. For each further agent: cello notifier-add mac --same-as <first agent> --agent <name>.",
      "Open the CELLO widget for Mac if it isn't open, click Turn on, and choose Allow when macOS asks. That covers every agent on this Mac.",
    ],
    params: [
      { name: "build", kind: "boolean", description: "Build Mac widget from widgets/mac checkout (needs Xcode CLI tools)." },
      { name: "app", kind: "string", description: "Path to a custom CELLO.app to install in ~/Applications." },
      { name: "route_only", kind: "boolean", description: "Save route only when Mac widget is already installed." },
    ],
  },
] as const satisfies readonly NotifierType[];

export type NotifierTypeName = (typeof NOTIFIER_TYPES)[number]["name"];

export function notifierType(name: unknown): NotifierType | undefined {
  return NOTIFIER_TYPES.find((type) => type.name === name);
}

// The command a person runs to add this notifier, for a refusal to relay. A secret is never echoed: its flag carries a
// placeholder, and same_as stands in for it.
export function addCommand(params: Record<string, unknown>, agent: string, quote: (value: unknown) => string): string {
  const type = notifierType(params["type"]);
  const flag = (name: string): string => `--${name.replaceAll("_", "-")}`;
  const own = type?.params ?? [];
  const secrets = own.filter((p) => p.secret).map((p) => ` ${flag(p.name)} <${p.name.split("_").at(-1) ?? p.name}>`).join("");
  const given = own.filter((p) => !p.secret && params[p.name] !== undefined).map((p) => ` ${flag(p.name)} ${quote(params[p.name])}`).join("");
  const route = params["same_as"] === undefined ? secrets : ` --same-as ${quote(params["same_as"])}`;
  return `cello notifier-add ${quote(params["type"])}${route}${given}${params["name"] === undefined ? "" : ` --name ${quote(params["name"])}`} --agent ${agent}`;
}

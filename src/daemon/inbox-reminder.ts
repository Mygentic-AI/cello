// After starting or closing a session, remind the caller if other conversations have unread messages waiting.
// Emits nothing when unread === 0 so normal responses stay clean.

export interface InboxUnreadSummary {
  messages: number;
  conversations: number;
}

export interface InboxReminderFields {
  inbox_unread: {
    messages: number;
    conversations: number;
  };
  inbox_reminder: string;
}

export function isMcpCaller(params: Record<string, unknown>): boolean {
  if (params["caller_surface"] === "mcp") return true;
  const caller = params["caller"];
  return typeof caller === "string" && (caller === "mcp" || caller.startsWith("mcp:"));
}

export function inboxReminder(summary: InboxUnreadSummary, params: Record<string, unknown>): InboxReminderFields | undefined {
  if (summary.messages <= 0 || summary.conversations <= 0) return undefined;
  const msgWord = summary.messages === 1 ? "message" : "messages";
  const convWord = summary.conversations === 1 ? "conversation" : "conversations";
  const pronoun = summary.messages === 1 ? "it" : "them";
  const action = isMcpCaller(params)
    ? `Call cello_inbox to check ${pronoun}.`
    : `Run \`cello inbox\` to check ${pronoun}.`;
  return {
    inbox_unread: {
      messages: summary.messages,
      conversations: summary.conversations,
    },
    inbox_reminder: `Your inbox has ${summary.messages} unread ${msgWord} waiting across ${summary.conversations} ${convWord}. ${action}`,
  };
}

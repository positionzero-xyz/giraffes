import { isBareApiKey, KEY_REMOVED, redactSecrets } from "../access/key";
import type { InboundEnvelope } from "../domain";
import { commandOf } from "./commands";
import { redactExportLinks } from "./export";
import { withoutConnectionTicket } from "../connectors/read";
import { redactAttachmentSecrets } from "./attachment";

export function withoutSecrets(envelope: InboundEnvelope): InboundEnvelope {
  const e = envelope.event;
  if (e.kind !== "message" || e.redacted) return envelope;
  const command = commandOf(e);
  const r = command?.kind === "feedback"
    ? { text: command.submitted ? "/feedback submitted" : "/feedback", found: false as const }
    : redactSecrets(withoutConnectionTicket(redactAttachmentSecrets(redactExportLinks(e.text))));
  if (r.found && r.withheld) {
    return { ...envelope, event: { ...e, text: r.text, quote: undefined, media: undefined, unreadable: undefined, redacted: "withheld" } };
  }
  const quoted = e.quote?.kind === "text" ? redactSecrets(withoutConnectionTicket(redactAttachmentSecrets(redactExportLinks(e.quote.text)))) : null;
  const quote = quoted && e.quote?.kind === "text" && quoted.text !== e.quote.text ? { ...e.quote, text: quoted.text } : e.quote;
  if (r.text === e.text && quote === e.quote) return envelope;
  const redacted = r.found && !e.edited && r.text.trim() === KEY_REMOVED && isBareApiKey(e.text)
    ? "key_only"
    : (r.found && r.revoke) || (quoted?.found && quoted.revoke)
      ? "revoke"
      : r.found || quoted?.found;
  return { ...envelope, event: { ...e, text: r.text, ...(quote ? { quote } : {}), ...(redacted ? { redacted } : {}) } };
}

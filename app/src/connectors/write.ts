import { z } from "zod";
import type { Language } from "../domain";
import { redactSecrets } from "../access/key";
import { CalendarItem } from "./calendar-account";
import { ProviderEventItem } from "./provider-account";

const Label = z.string().trim().min(1).max(120).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
const Instant = z.iso.datetime({ offset: true });
const Content = z.string().trim().min(1).max(400).refine((value) => !/[\u0000-\u0008\u000b-\u001f]/u.test(value) && !redactSecrets(value).found);

const effects = [
  z.strictObject({ kind: z.literal("mail_send"), to: z.email().max(254), subject: Label, body: Content }),
  z.strictObject({ kind: z.literal("calendar_create"), title: Label, start: Instant, end: Instant }),
  z.strictObject({ kind: z.literal("calendar_move"), reference: z.uuid(), title: Label, start: Instant, end: Instant }),
] as const;
export const ConnectionEffectSchema = z.discriminatedUnion("kind", effects);

export type ConnectionEffect = z.infer<typeof ConnectionEffectSchema>;
export const ConnectionWriteSchema = z.object({
  type: z.literal("write_connection"),
  account: z.uuid().describe("The account ID as listed under Connected accounts."),
  effect: z.discriminatedUnion("kind", [
    ...effects,
    z.strictObject({ kind: z.literal("mail_reply"), reference: z.uuid(), body: Content }),
  ]),
});

export const ConnectionWriteArgs = z.strictObject({
  account: z.uuid(),
  revision: z.number().int().min(1),
  sender: z.email().nullable(),
  calendar: z.url().optional(),
  item: CalendarItem.optional(),
  providerItem: ProviderEventItem.optional(),
  mailThread: z.strictObject({ id: z.string().max(250), references: z.array(z.string().max(250)).max(50) }).optional(),
  effect: ConnectionEffectSchema,
});

export function writePreview(label: string, effect: ConnectionEffect, language: Language): string | null {
  if (effect.kind === "mail_send") {
    return language === "th"
      ? `ส่งจาก ${label} ถึง ${effect.to}\nหัวข้อ: ${effect.subject}\n\n${effect.body}`
      : `Send from ${label} to ${effect.to}\nSubject: ${effect.subject}\n\n${effect.body}`;
  }
  if (Date.parse(effect.start) >= Date.parse(effect.end)) return null;
  const action = language === "th" ? (effect.kind === "calendar_create" ? "เพิ่ม" : "ย้าย") : (effect.kind === "calendar_create" ? "Add" : "Move");
  return `${action} "${effect.title}" (${label})\n${effect.start} → ${effect.end}`;
}

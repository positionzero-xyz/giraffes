import type { z } from "zod";
import type { Purpose } from "../model/routes";
import { CompactionOutputSchema } from "./compaction";
import { ConnectedTurnOutputSchema, TurnOutputSchema } from "./turn";
import { ConnectionAnswerSchema } from "../connectors/read";

export const OUTPUTS = { turn: TurnOutputSchema, compaction: CompactionOutputSchema, planning: ConnectionAnswerSchema } as const satisfies Readonly<Record<Purpose, z.ZodType>>;
type PurposeOutput = Omit<typeof OUTPUTS, "turn"> & { readonly turn: typeof ConnectedTurnOutputSchema };
export type Output<P extends Purpose> = z.infer<PurposeOutput[P]>;

export const outputOf = <P extends Purpose>(p: P, connected = false): z.ZodType<Output<P>> =>
  (p === "turn" && connected ? ConnectedTurnOutputSchema : OUTPUTS[p]) as unknown as z.ZodType<Output<P>>;

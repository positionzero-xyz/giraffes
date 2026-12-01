// Giraffe's tool server for the box's Claude Code session, over stdio: `node giraffe-mcp.ts <tools.json>`.
// It applies nothing. It answers "noted" to a call whose arguments fit the tool's schema, so the model can fix a bad
// call in the same turn. The Worker checks and applies accepted calls and records refusals.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { readSendFile } from "./send-file.ts";

type Json = Record<string, unknown>;
type Tool = { readonly name: string; readonly description: string; readonly inputSchema: Json };

const tools = JSON.parse(readFileSync(process.argv[2], "utf8")) as Tool[];
const workspace = process.argv[3];
let attached = false;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function typeOk(type: unknown, value: unknown): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number" || type === "integer") return typeof value === "number";
  if (type === "null") return value === null;
  return true;
}

/** Required keys, types, enums and the task ref pattern. Deeper rules are the Worker's. */
function problems({ name, inputSchema: schema }: Tool, args: Json): string[] {
  const props = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const out = required.filter((k) => !(k in args)).map((k) => `missing ${k}`);
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!isObject(p)) {
      out.push(`unknown field ${k}`);
      continue;
    }
    const fits = (b: Json): boolean =>
      Array.isArray(b.anyOf)
        ? b.anyOf.filter(isObject).some(fits)
        : typeOk(b.type, v) &&
          (!Array.isArray(b.enum) || b.enum.includes(v)) &&
          (name !== "task" || k !== "ref" || typeof b.pattern !== "string" || (typeof v === "string" && new RegExp(b.pattern).test(v)));
    if (!fits(p)) out.push(`${k} has the wrong type or value`);
  }
  return out;
}

const send = (msg: Json) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

// The CLI exposes error content as text in its tool result. Keep each problem intact through that encoding.
const refused = (problems: string[]): Json => ({ content: [{ type: "text", text: JSON.stringify({ problems }) }], isError: true });

async function answer(method: string, params: Json): Promise<Json> {
  switch (method) {
    case "initialize":
      return { protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "giraffe", version: "1" } };
    case "tools/list":
      return { tools };
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) return refused([`No tool named ${String(params.name)}.`]);
      const args = isObject(params.arguments) ? params.arguments : {};
      const wrong = problems(tool, args);
      if (wrong.length > 0) return refused(wrong);
      if (tool.name === "send_file") {
        if (!workspace || typeof args.path !== "string") return refused(["The workspace is unavailable."]);
        if (attached) return refused(["One file can be attached per reply."]);
        const result = await readSendFile(workspace, args.path, typeof args.caption === "string" ? args.caption : undefined);
        if (result.kind === "refused") return refused([result.problem]);
        if (attached) return refused(["One file can be attached per reply."]);
        attached = true;
        return { content: [{ type: "text", text: "File ready to send after your reply." }] };
      }
      return { content: [{ type: "text", text: "Noted. Giraffe applies it when your reply is sent, and tells the person if code refuses it." }] };
    }
    default:
      return {};
  }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!isObject(msg) || typeof msg.method !== "string" || msg.id === undefined) return;
  send({ id: msg.id, result: await answer(msg.method, isObject(msg.params) ? msg.params : {}) });
});

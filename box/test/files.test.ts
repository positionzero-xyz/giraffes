import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { createBox } from "../src/server.ts";
import { startMock, type RunningMock } from "./mock.ts";

// BOX_TEST_CLI points at the Linux CLI inside the box image; the default is the sibling npm install.
const CLI = process.env.BOX_TEST_CLI ?? fileURLToPath(new URL("../node_modules/@anthropic-ai/claude-code/bin/claude.exe", import.meta.url));
const TOKEN = "b-files-test-token-0123456789abcdefghijklmnop";
const APPEND = "You are Giraffe, a personal assistant.";
const REMEMBER = { name: "remember", description: "Remember a fact.", inputSchema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] } };

/** A real PNG, 2x2 unless given a size, because the CLI decodes every image and sends a note in place of one it can't read. */
function png(marker: string, width = 2, height = 2): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = (y: number) => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, y % 2 === 0 ? 0x40 : 0xc0)]);
  const rows = width === 2 && height === 2 ? Buffer.from([0, 255, 0, 0, 0, 0, 255, 0, 0, 255, 0, 255, 255, 0]) : Buffer.concat(Array.from({ length: height }, (_, y) => row(y)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from(`Comment\0${marker}`, "latin1")),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const PHOTO_MARKER = "BOX-PHOTO-MARKER-5e1d";
const PNG = png(PHOTO_MARKER);
const PDF = Buffer.from("%PDF-1.4\nBOX-PDF-MARKER-0b7c\n%%EOF");
const image = { type: "image", media_type: "image/png", data: PNG.toString("base64") };
const document = { type: "document", media_type: "application/pdf", data: PDF.toString("base64") };

const dir = mkdtempSync(join(tmpdir(), "box-files-"));
const script = join(dir, "script.json");
const dumps = join(dir, "dumps");
const stateDir = join(dir, "state");
const scratch = join(dir, "tmp");
mkdirSync(stateDir, { recursive: true });
const server = createBox({ token: TOKEN, cli: [CLI], sessionFile: join(dir, ".giraffe-session"), home: join(dir, "home"), configDir: join(dir, "config"), scratchDirs: [scratch], stateFile: join(stateDir, "erase.json") });
let mock: RunningMock | undefined;
let base = "";

const body = (turn: string, files: readonly object[], session: string | null = null) => ({ model: "claude-haiku-5-5", append: APPEND, session, turn, fresh: null, tools: [REMEMBER], files });

async function post(path: string, payload: object): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { status: res.status, body: await res.json() };
}

/** The newest request the CLI made to the Messages API with Giraffe's tools on it. */
function lastSent(): { messages: { role: string; content: unknown }[] } {
  const files = readdirSync(dumps).map((f) => ({ n: Number(f.match(/-(\d+)\.json$/)?.[1]), f })).sort((a, b) => a.n - b.n);
  for (const { f } of files.reverse()) {
    const b = JSON.parse(readFileSync(join(dumps, f), "utf8") || "{}");
    if (Array.isArray(b.tools) && b.tools.some((t: { name: string }) => t.name.startsWith("mcp__giraffe__"))) return b;
  }
  throw new Error("the CLI sent no agent request");
}

function filesHolding(root: string, needle: string): string[] {
  if (!existsSync(root)) return [];
  const paths = statSync(root).isFile()
    ? [root]
    : readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  return paths.filter((path) => readFileSync(path).includes(needle));
}

describe("files on an agent turn through the real Claude Code CLI", { skip: existsSync(CLI) ? false : "the pinned CLI is not installed (npm ci in box/)" }, () => {
  before(async () => {
    for (const k of Object.keys(process.env)) if (k.startsWith("CLAUDE") || k.startsWith("ANTHROPIC")) delete process.env[k];
    writeFileSync(script, JSON.stringify({ calls: [], text: "" }));
    mkdirSync(dumps);
    mock = await startMock(join(dir, "mock.log"), dumps, script);
    // On the box the system temp folder is one of the erase's scratch folders; here the CLI's temp is the test's.
    mkdirSync(scratch, { recursive: true });
    Object.assign(process.env, { TMPDIR: scratch, TEMP: scratch, TMP: scratch });
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: join(dir, "config"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`, ANTHROPIC_API_KEY: "sk-ant-api03-mock-not-a-key" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    mock?.proc.kill();
  });

  it("sends a photo and a PDF to the Messages API as image and document blocks, ahead of the turn's text", async () => {
    writeFileSync(script, JSON.stringify({ calls: [], text: "A giraffe and a menu." }));
    const r = await post("agent/files", body("New\nPerson: [photo]\nPerson: [PDF] what are these?", [image, document]));
    assert.equal(r.status, 200);
    assert.equal(r.body.text, "A giraffe and a menu.");
    const user = lastSent().messages.filter((m) => m.role === "user").at(-1);
    assert.ok(Array.isArray(user?.content));
    const blocks = user.content as { type: string; source?: { type: string; media_type: string; data: string }; text?: string }[];
    assert.deepEqual(blocks.slice(0, 2).map((b) => [b.type, b.source?.type, b.source?.media_type, b.source?.data]), [
      ["image", "base64", "image/png", image.data],
      ["document", "base64", "application/pdf", document.data],
    ]);
    assert.ok(blocks.slice(2).some((b) => b.type === "text" && /what are these\?/.test(b.text ?? "")), JSON.stringify(blocks.slice(2)));
  });

  it("removes a session's saved images along with its transcript when the Worker rolls the session", async () => {
    writeFileSync(script, JSON.stringify({ calls: [], text: "A giraffe." }));
    const marker = "BOX-ROLL-MARKER-77aa";
    const first = await post("agent/files", body("New\nPerson: [photo]", [{ ...image, data: png(marker).toString("base64") }]));
    assert.equal(first.status, 200);
    assert.ok(filesHolding(scratch, marker).length > 0, "the CLI keeps a copy of the photo in its temp folder");

    writeFileSync(script, JSON.stringify({ calls: [], text: "Rolled." }));
    const rolled = await post("agent", { ...body("New\nPerson: hi", []), files: undefined });
    assert.equal(rolled.status, 200);
    assert.notEqual(rolled.body.session.id, first.body.session.id);
    assert.deepEqual(filesHolding(scratch, marker), []);
    assert.deepEqual(filesHolding(join(dir, "config"), png(marker).toString("base64")), []);
  });

  const newestBlocks = () => {
    const user = lastSent().messages.filter((m) => m.role === "user").at(-1);
    return (Array.isArray(user?.content) ? user.content : []) as { type: string; text?: string; source?: { media_type: string; data: string } }[];
  };

  it("shrinks a photo wider than 2000 px before it reaches the API, and passes a smaller one unchanged", async () => {
    writeFileSync(script, JSON.stringify({ calls: [], text: "A wide photo." }));
    const wide = png("WIDE", 3000, 40).toString("base64");
    assert.equal((await post("agent/files", body("New\nPerson: [photo]", [{ ...image, data: wide }]))).status, 200);
    const sentWide = newestBlocks().find((b) => b.type === "image");
    assert.equal(sentWide?.source?.media_type, "image/png");
    const width = Buffer.from(sentWide?.source?.data ?? "", "base64").readUInt32BE(16);
    assert.ok(width <= 2000, `sent ${width} px wide`);

    const narrow = png("NARROW", 1900, 40).toString("base64");
    assert.equal((await post("agent/files", body("New\nPerson: [photo]", [{ ...image, data: narrow }]))).status, 200);
    assert.equal(newestBlocks().find((b) => b.type === "image")?.source?.data, narrow);
  });

  it("sends only the CLI's own note for an image it can't decode (an open gap: the model answers without the photo)", async () => {
    writeFileSync(script, JSON.stringify({ calls: [], text: "ok" }));
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x5a)]).toString("base64");
    assert.equal((await post("agent/files", body("New\nPerson: [photo]", [{ type: "image", media_type: "image/jpeg", data: broken }]))).status, 200);
    const blocks = newestBlocks();
    assert.equal(blocks.some((b) => b.type === "image"), false);
    assert.match(blocks[0]?.text ?? "", /^\[Image could not be processed/);
  });

  it("refuses files it would not pass on", async () => {
    const turn = "New\nPerson: [photo]";
    const bad: [string, object][] = [
      ["a type Claude can't read", { ...image, media_type: "image/heic" }],
      ["a PDF marked as an image", { ...image, media_type: "application/pdf" }],
      ["data that isn't base64", { ...image, data: "not base64!" }],
      ["an unknown block", { type: "audio", media_type: "audio/ogg", data: image.data }],
    ];
    for (const [why, file] of bad) assert.equal((await post("agent/files", body(turn, [file]))).status, 400, why);
    assert.equal((await post("agent/files", body(turn, []))).status, 400, "no files on the files route");
    assert.equal((await post("agent/files", body(turn, Array.from({ length: 5 }, () => image)))).status, 400, "more files than one turn takes");
  });

  it("keeps a photo only in the person's session transcript, and an erase leaves no copy on the box", async () => {
    writeFileSync(script, JSON.stringify({ calls: [], text: "A giraffe." }));
    const r = await post("agent/files", body("New\nPerson: [photo]", [image]));
    assert.equal(r.status, 200);
    // Everything on the box's side; the mock API's dumps and log are the far side of the wire.
    const roots = [join(dir, "config"), join(dir, "home"), scratch, stateDir, join(dir, ".giraffe-session")];
    const copies = () => roots.flatMap((root) => [...filesHolding(root, image.data), ...filesHolding(root, PHOTO_MARKER)]);
    const before = copies();
    assert.ok(before.some((path) => path.endsWith(`${r.body.session.id}.jsonl`)), `the transcript should hold the photo: ${before.join(", ")}`);
    const swept = [join(dir, "config"), scratch];
    assert.ok(before.every((path) => swept.some((root) => path.startsWith(root))), `every copy is in a folder the erase empties: ${before.join(", ")}`);

    const erased = await post("erase", { epoch: 1 });
    assert.equal(erased.status, 200);
    assert.deepEqual(copies(), []);
    assert.deepEqual(roots.flatMap((root) => filesHolding(root, document.data)), []);
  });
});

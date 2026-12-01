import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

function workspace(t: TestContext): { root: string; work: string } {
  const root = mkdtempSync(join(tmpdir(), "send-file-test-"));
  const work = join(root, "work");
  mkdirSync(work);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, work };
}

test("send_file recognizes files by their bytes and uses a matching extension", async (t) => {
  const { work } = workspace(t);
  const { readSendFile } = await import("../src/send-file.ts");
  const fixtures: [Buffer | string, string, string][] = [
    ["month,total\n\"May, 2026\",12\n", "csv", "text/csv"],
    ["Plain text\n", "txt", "text/plain"],
    ["<!doctype html><p>Here's your app.", "html", "text/html"],
    ["%PDF-1.7\n%%EOF", "pdf", "application/pdf"],
    [Buffer.from("504b0506000000000000000000000000000000000000", "hex"), "zip", "application/zip"],
  ];
  for (const [bytes, extension, mimeType] of fixtures) {
    writeFileSync(join(work, "report.exe"), bytes);
    const result = await readSendFile(work, "report.exe", "A caption");
    assert.deepEqual(result, {
      kind: "ok", file: { fileName: "report." + extension, mimeType, data: Buffer.from(bytes).toString("base64"), caption: "A caption" },
    });
  }
});

test("send_file accepts PNG and JPEG and converts WebP to a compatible image", async (t) => {
  const { work } = workspace(t);
  const { readSendFile } = await import("../src/send-file.ts");
  for (const format of ["png", "jpeg", "webp"] as const) {
    const bytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: "blue" } }).toFormat(format).toBuffer();
    writeFileSync(join(work, "chart.bin"), bytes);
    const result = await readSendFile(work, "chart.bin");
    assert.equal(result.kind, "ok");
    assert.equal(result.file.mimeType, format === "png" ? "image/png" : "image/jpeg");
    const image = await sharp(Buffer.from(result.file.data, "base64")).metadata();
    assert.equal(image.format, format === "png" ? "png" : "jpeg");
    assert.equal(image.width, 20);
  }
});

test("the MCP rejects escaping paths, credential symlinks, oversized files and disallowed contents before accepting a file", async (t) => {
  const { root, work } = workspace(t);
  const credentials = join(root, "private", "credentials.json");
  mkdirSync(join(root, "private"));
  writeFileSync(credentials, "unreadable credentials");
  symlinkSync(credentials, join(work, "chart.txt"), "file");
  symlinkSync(join(root, "private"), join(work, "indirect"), "junction");
  writeFileSync(join(work, "huge.txt"), Buffer.alloc(1_000_001, 65));
  writeFileSync(join(work, "pretend.png"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x00]));
  writeFileSync(join(work, "real.txt"), "The result.");
  const config = join(root, "tools.json");
  writeFileSync(config, JSON.stringify([{
    name: "send_file", description: "Send a file", inputSchema: {
      type: "object", properties: { path: { type: "string" }, caption: { type: "string" } }, required: ["path"],
    },
  }]));
  const script = fileURLToPath(new URL("../src/giraffe-mcp.ts", import.meta.url));
  const cli = spawn(process.execPath, [script, config, work], { stdio: ["pipe", "pipe", "inherit"] });
  const replies = createInterface({ input: cli.stdout })[Symbol.asyncIterator]();
  t.after(() => { cli.stdin.end(); cli.kill(); });
  let id = 0;
  async function call(path: string) {
    cli.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "send_file", arguments: { path } } }) + "\n");
    const reply = await replies.next();
    assert.ok(!reply.done, "MCP answered");
    return JSON.parse(reply.value).result;
  }
  for (const path of [credentials, "../private/credentials.json", "chart.txt", "indirect/credentials.json"]) {
    const refusal = await call(path);
    assert.equal(refusal.isError, true);
    assert.match(refusal.content[0].text, /inside the workspace/);
    assert.doesNotMatch(JSON.stringify(refusal), /unreadable credentials/);
  }
  for (const [path, message] of [["huge.txt", /over 1 MB/], ["pretend.png", /supported format/]] as const) {
    const refusal = await call(path);
    assert.equal(refusal.isError, true);
    assert.match(refusal.content[0].text, message);
  }
  const result = await call(join(work, "real.txt"));
  assert.match(result.content[0].text, /ready to send/);
  assert.doesNotMatch(JSON.stringify(result), /The result/);
  assert.match((await call("real.txt")).content[0].text, /One file/);
});

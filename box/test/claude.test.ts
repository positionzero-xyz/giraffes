import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { agentArgs, deleteSessionTranscripts, type AgentRequest } from "../src/claude.ts";

const SESSION = { id: "123e4567-e89b-42d3-a456-426614174000", resume: false };
const request: AgentRequest = {
  model: "claude-haiku-5-5",
  append: "You are Giraffe.",
  session: null,
  turn: "New\nPerson: hi",
  fresh: "New\nPerson: hi",
  tools: [],
  at: null,
};

describe("agent CLI arguments", () => {
  it("uses no-session-persistence only for one-off turns", () => {
    assert.equal(agentArgs({ ...request, ephemeral: true }, "tools.json", SESSION).includes("--no-session-persistence"), true);
    assert.equal(agentArgs(request, "tools.json", SESSION).includes("--no-session-persistence"), false);
  });
});

describe("session cleanup", () => {
  it("still removes a transcript when the temp folder can't be listed", () => {
    const config = mkdtempSync(join(tmpdir(), "box-cleanup-"));
    const transcript = join(config, "projects", "p", `${SESSION.id}.jsonl`);
    mkdirSync(join(config, "projects", "p"), { recursive: true });
    writeFileSync(transcript, "{}");
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    const missing = join(config, "no-such-temp");
    Object.assign(process.env, { TMPDIR: missing, TEMP: missing, TMP: missing });
    try {
      assert.equal(deleteSessionTranscripts(config, [SESSION.id]), true);
      assert.equal(deleteSessionTranscripts(config, []), true);
    } finally {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    assert.equal(existsSync(transcript), false);
  });
});

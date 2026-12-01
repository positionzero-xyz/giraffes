import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { pageFor } from "../src/render.ts";

const RENDER = fileURLToPath(new URL("../src/render.ts", import.meta.url));
// The page column is 600 CSS px less 24 px padding each side; at scale 2 full-width content is at least this wide.
const FULL_WIDTH_PX = 2 * 552;

function findBrowser(): string | undefined {
  if (process.env.RENDER_BROWSER) return process.env.RENDER_BROWSER;
  if (existsSync("/usr/local/bin/chrome-headless-shell")) return "/usr/local/bin/chrome-headless-shell";
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? "", "ms-playwright") : join(homedir(), ".cache", "ms-playwright"));
  for (const build of existsSync(root) ? readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell-")) : []) {
    for (const dir of readdirSync(join(root, build))) {
      const bin = join(root, build, dir, process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell");
      if (existsSync(bin)) return bin;
    }
  }
  return undefined;
}

const browser = findBrowser();
// Skipped per test, not per suite, so a run without a browser shows up in the skipped count CI checks.
const needsBrowser = browser ? {} : { skip: "no headless Chromium found (set RENDER_BROWSER)" };

type Run = { readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly ms: number; readonly png?: Buffer };

function render(t: TestContext, markdown: string, env: NodeJS.ProcessEnv = {}, keepStdinOpen = false): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), "render-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "in.md");
  const output = join(dir, "out.png");
  writeFileSync(input, markdown);
  const started = Date.now();
  const child = spawn(process.execPath, [RENDER, keepStdinOpen ? "-" : input, output], {
    env: { ...process.env, RENDER_BROWSER: browser, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!keepStdinOpen) child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
  const guard = setTimeout(() => child.kill("SIGKILL"), 90_000);
  return new Promise((resolve) => child.on("close", (code) => {
    clearTimeout(guard);
    child.stdin.destroy();
    resolve({ code, stdout, stderr, ms: Date.now() - started, ...(existsSync(output) ? { png: readFileSync(output) } : {}) });
  }));
}

async function picture(run: Run) {
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.png, "no PNG was written");
  assert.ok(run.png.length < 1_000_000, `${run.png.length} bytes`);
  const { format, width = 0, height = 0 } = await sharp(run.png).metadata();
  assert.equal(format, "png");
  assert.ok(width + height <= 10_000 && height <= 20 * width && width <= 20 * height, `${width}x${height}`);
  assert.match(run.stdout, new RegExp(`${width}x${height} pixels`));
  return { width, height };
}

async function pixelsNear(png: Buffer, [r, g, b]: readonly [number, number, number]): Promise<number> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let n = 0;
  for (let i = 0; i < info.width * info.height * 3; i += 3) {
    if (Math.abs(data[i] - r) + Math.abs(data[i + 1] - g) + Math.abs(data[i + 2] - b) < 30) n++;
  }
  return n;
}

const plainError = (run: Run, pattern: RegExp) => {
  assert.equal(run.code, 1, run.stdout);
  assert.match(run.stderr, pattern);
  assert.doesNotMatch(run.stderr, /\n\s+at /, "no stack trace");
  assert.equal(run.png, undefined);
};

const FORMULA = "ดอกเบี้ยทบต้น (compound interest) คือดอกเบี้ยที่คิดจากเงินต้นรวมกับดอกเบี้ยที่ได้ก่อนหน้า เช่น ฝากเงินที่ธนาคาร 10,000 บาท\n\n" +
  "$$\\text{ยอดเงิน} = P\\left(1 + \\frac{r}{n}\\right)^{nt}$$\n\nwhere $P$ is the principal and $r$ the yearly rate.";

describe("render draws Markdown as a PNG for chat", () => {
  it("turns $...$ and $$...$$ into typeset math and leaves prices alone", () => {
    const page = pageFor(FORMULA + "\n\nIt costs $5 and $10.");
    assert.ok(typeof page !== "string", String(page));
    assert.equal(page.html.match(/class="katex"/g)?.length, 3);
    assert.doesNotMatch(page.html.replace("$5 and $10", ""), /\$/);
  });

  it("draws a Thai and English formula wide and sharp", needsBrowser, async (t) => {
    const { width } = await picture(await render(t, FORMULA));
    assert.ok(width >= FULL_WIDTH_PX, `${width} px wide`);
  });

  it("draws a bar chart from Chart.js JSON", needsBrowser, async (t) => {
    const chart = { type: "bar", data: { labels: ["ม.ค.", "ก.พ.", "มี.ค."], datasets: [{ label: "ยอดขาย Sales", data: [1200, 950, 1430], backgroundColor: "#3b82f6" }] } };
    const run = await render(t, "```chart\n" + JSON.stringify(chart) + "\n```\n");
    const { width } = await picture(run);
    assert.ok(width >= FULL_WIDTH_PX, `${width} px wide`);
    assert.ok(await pixelsNear(run.png!, [0x3b, 0x82, 0xf6]) > 20_000, "the bars were drawn");
  });

  it("draws a Mermaid diagram", needsBrowser, async (t) => {
    const run = await render(t, "```mermaid\nflowchart LR\n  A[เริ่ม Start] --> B{ที่นี่ไหม?}\n  B -- ใช่ --> C[ปั้นดิน]\n  B -- No --> D[จบ End]\n```\n");
    const { width } = await picture(run);
    assert.ok(width >= FULL_WIDTH_PX, `${width} px wide`);
    assert.ok(await pixelsNear(run.png!, [0xec, 0xec, 0xff]) > 5_000, "the nodes were drawn");
  });

  it("draws a table", needsBrowser, async (t) => {
    const rows = ["| สินค้า | ราคา (บาท) | หมายเหตุ |", "|---|---:|---|", "| น้ำปลา | 35 | ขวดใหญ่ 700 ml ใช้ได้นานกว่าขวดเล็กและคุ้มกว่าเมื่อคิดต่อมิลลิลิตร |", "| ข้าวหอมมะลิ | 189 | 5 kg |"];
    const { width } = await picture(await render(t, rows.join("\n") + "\n"));
    assert.ok(width >= FULL_WIDTH_PX, `${width} px wide`);
  });

  it("names the formula, diagram or chart that could not be drawn", needsBrowser, async (t) => {
    plainError(await render(t, "Fine $x$ then broken $\\frac{1}{$ here."), /^Formula 2 \(\\frac\{1\}\{\) could not be drawn: KaTeX parse error/m);
    plainError(await render(t, "```mermaid\nflowchart LR\n  A --> \n  -->> B[\n```\n"), /^Diagram 1 could not be drawn: /m);
    plainError(await render(t, "```chart\n{\"type\": \"bar\", data: }\n```\n"), /^Chart 1 is not valid JSON/m);
    plainError(await render(t, "```chart\n{\"labels\": [1, 2]}\n```\n"), /^Chart 1 needs a Chart\.js config with "type" and "data"\./m);
  });

  it("refuses a picture too tall for chat apps", needsBrowser, async (t) => {
    const rows = Array.from({ length: 400 }, (_, i) => `| ${i} | แถวที่ ${i} |`);
    plainError(await render(t, ["| n | row |", "|---|---|", ...rows].join("\n") + "\n"), /over what chat apps accept .* Make it shorter\./);
  });

  it("loads nothing from outside the page", needsBrowser, async (t) => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => server.close());
    const { port } = server.address() as { port: number };
    const run = await render(t, `\`\`\`mermaid\nflowchart LR\n  A["<img src='http://127.0.0.1:${port}/probe.png'>"] --> B\n\`\`\`\n\n[a link](http://127.0.0.1:${port}/link) ![an image](http://127.0.0.1:${port}/image.png)\n`);
    plainError(run, new RegExp(`tried to load http://127\\.0\\.0\\.1:${port}/probe\\.png`));
    assert.deepEqual(requests, []);
  });

  it("gives up with a plain error when the input never finishes arriving", async (t) => {
    const run = await render(t, "", { RENDER_TIMEOUT_MS: "1000" }, true);
    plainError(run, /^Rendering took longer than 1 s and was stopped\./m);
    assert.ok(run.ms < 10_000, `${run.ms} ms`);
  });

  it("kills a browser that never answers when time runs out", { skip: process.platform === "win32" ? "needs a shell script standing in for the browser" : false }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "render-hang-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const pidFile = join(dir, "pid");
    const hang = join(dir, "browser.sh");
    writeFileSync(hang, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 300\n`);
    chmodSync(hang, 0o755);
    const run = await render(t, "Hello $x$", { RENDER_BROWSER: hang, RENDER_TIMEOUT_MS: "2000" });
    plainError(run, /^Rendering took longer than 2 s and was stopped\./m);
    assert.ok(run.ms < 10_000, `${run.ms} ms`);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `the stand-in browser ${pid} is still running`);
  });
});

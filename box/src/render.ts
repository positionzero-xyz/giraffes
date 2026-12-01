// render <input.md | -> <output.png>: draws Markdown with $math$, $$math$$, ```mermaid and ```chart (Chart.js JSON) blocks
// and tables as a PNG for chat, with the box's headless Chromium. Every library and font comes from the image; the page
// can load only those, so it reaches neither the network nor local files.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import katex from "katex";
import MarkdownIt from "markdown-it";
import { chromium, type Browser } from "playwright-core";
import sharp from "sharp";

const katexMath = createRequire(import.meta.url)("@vscode/markdown-it-katex").default;

const ORIGIN = "https://render.invalid";
// 600 CSS px at scale 2 is 1200 px, about a phone's full-screen width and under the 1280 px Telegram keeps for photos.
// A wider formula, table or diagram widens the page to fit it.
const WIDTH = 600;
const SCALE = 2;
// A picture too big for chat apps at scale 2 is taken at 1 pixel per CSS px, where text is the size a desktop browser
// shows. Any smaller and formula scripts blur, so a picture too big even then is refused.
const SHOTS = [{ scale: SCALE, mode: "device" }, { scale: 1, mode: "css" }] as const;
const PADDING = 24;
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS) || 30_000;
const BROWSER = process.env.RENDER_BROWSER ?? "/usr/local/bin/chrome-headless-shell";
const FONT = '"Liberation Sans", Arial, Loma, sans-serif';
const MODULES = new URL("../node_modules/", import.meta.url);

const ASSETS: ReadonlyMap<string, string> = new Map([
  ["/katex.min.css", "katex/dist/katex.min.css"],
  ["/mermaid.min.js", "mermaid/dist/mermaid.min.js"],
  ["/chart.umd.min.js", "chart.js/dist/chart.umd.min.js"],
]);

const STYLE = `
html, body { margin: 0; background: #fff; }
#page { width: ${WIDTH}px; box-sizing: border-box; padding: ${PADDING}px; color: #1f2328; font: 18px/1.5 ${FONT}; overflow-wrap: anywhere; }
#page > :first-child { margin-top: 0; }
#page > :last-child { margin-bottom: 0; }
.katex { font-size: 1.15em; }
.katex-display { margin: 0.6em 0; }
table { border-collapse: collapse; margin: 0.6em 0; }
th, td { border: 1px solid #d0d7de; padding: 6px 12px; overflow-wrap: normal; }
th { background: #f6f8fa; }
code, pre { font-family: "Liberation Mono", monospace; font-size: 0.9em; background: #f6f8fa; }
pre { padding: 12px; white-space: pre-wrap; }
.drawing { margin: 0.6em 0; text-align: center; }
.drawing svg { height: auto; }
.chart { height: 340px; }
`;

type Json = Record<string, unknown>;
type Drawing = { readonly kind: "mermaid"; readonly source: string } | { readonly kind: "chart"; readonly config: Json };
type Page = { readonly html: string; readonly drawings: readonly Drawing[] };
type Rendered =
  | { readonly kind: "ok"; readonly png: Buffer; readonly width: number; readonly height: number }
  | { readonly kind: "failed"; readonly problem: string };

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0];
const clip = (text: string) => (text.length > 60 ? `${text.slice(0, 57)}...` : text);

function chartConfig(source: string, n: number): Json | string {
  let config: unknown;
  try {
    config = JSON.parse(source);
  } catch (err) {
    return `Chart ${n} is not valid JSON (${messageOf(err)}). Write the Chart.js config as plain JSON, with no functions or comments.`;
  }
  if (!isObject(config) || typeof config.type !== "string" || !isObject(config.data)) {
    return `Chart ${n} needs a Chart.js config with "type" and "data".`;
  }
  return config;
}

/** The HTML for one picture, or what is wrong with the input. Math and tables are drawn here; diagrams and charts in the browser. */
export function pageFor(markdown: string): Page | string {
  const problems: string[] = [];
  const drawings: Drawing[] = [];
  let formulas = 0;
  const md = new MarkdownIt({ html: false }).disable("image");
  md.use(katexMath, {
    enableFencedBlocks: true,
    katex: {
      renderToString(tex: string, options: { displayMode?: boolean }) {
        formulas++;
        try {
          return katex.renderToString(tex, { displayMode: options.displayMode, throwOnError: true, strict: "ignore", output: "html" });
        } catch (err) {
          problems.push(`Formula ${formulas} (${clip(tex.trim())}) could not be drawn: ${messageOf(err)}`);
          return "";
        }
      },
    },
  });
  const fence = md.renderer.rules.fence!;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const { info, content } = tokens[idx];
    const lang = info.trim().split(/\s+/)[0].toLowerCase();
    if (lang !== "mermaid" && lang !== "chart") return fence(tokens, idx, options, env, self);
    if (lang === "mermaid") {
      drawings.push({ kind: "mermaid", source: content });
    } else {
      const config = chartConfig(content, drawings.filter((d) => d.kind === "chart").length + 1);
      if (typeof config === "string") problems.push(config);
      else drawings.push({ kind: "chart", config });
    }
    return `<div class="drawing ${lang}" id="drawing-${drawings.length - 1}"></div>\n`;
  };
  const body = md.render(markdown);
  if (problems.length > 0) return problems.join("\n");
  if (!body.trim()) return "The input is empty. Write the Markdown to draw.";
  const scripts = [
    ...(drawings.some((d) => d.kind === "mermaid") ? ['<script src="/mermaid.min.js"></script>'] : []),
    ...(drawings.some((d) => d.kind === "chart") ? ['<script src="/chart.umd.min.js"></script>'] : []),
  ];
  const html = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/katex.min.css"><style>${STYLE}</style>${scripts.join("")}</head>` +
    `<body><main id="page">${body}</main></body></html>`;
  return { html, drawings };
}

type BrowserGlobals = {
  readonly mermaid: { initialize(config: Json): void; render(id: string, source: string): Promise<{ svg: string }> };
  readonly Chart: { new (canvas: HTMLCanvasElement, config: Json): unknown; defaults: { font: { family: string; size: number }; color: string } };
};

/** Runs in the page: draws each diagram and chart into its slot, or names the first one that failed. */
async function draw({ drawings, font }: { readonly drawings: readonly Drawing[]; readonly font: string }): Promise<string | null> {
  const { mermaid, Chart } = globalThis as unknown as BrowserGlobals;
  if (drawings.some((d) => d.kind === "mermaid")) mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "default", fontFamily: font });
  if (drawings.some((d) => d.kind === "chart")) {
    Chart.defaults.font.family = font;
    Chart.defaults.font.size = 15;
    Chart.defaults.color = "#1f2328";
  }
  const counts = { mermaid: 0, chart: 0 };
  for (const [i, d] of drawings.entries()) {
    const slot = document.getElementById(`drawing-${i}`)!;
    const n = ++counts[d.kind];
    try {
      if (d.kind === "mermaid") {
        slot.innerHTML = (await mermaid.render(`mermaid-${i}`, d.source)).svg;
        // Mermaid caps the drawing at its natural width but would shrink it into a narrower page; keep it full size.
        const svg = slot.querySelector("svg");
        if (svg?.style.maxWidth) svg.style.width = svg.style.maxWidth;
      } else {
        const canvas = document.createElement("canvas");
        slot.append(canvas);
        const options = { ...(d.config.options as Json | undefined), animation: false, responsive: true, maintainAspectRatio: false };
        new Chart(canvas, { ...d.config, options });
      }
    } catch (err) {
      return `${d.kind === "mermaid" ? "Diagram" : "Chart"} ${n} could not be drawn: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  // Layout first, so the math fonts it needs have started loading before we wait for them.
  document.body.getBoundingClientRect();
  await document.fonts.ready;
  // Settle every image a diagram label asked for, so a blocked one is known before the screenshot.
  await Promise.all([...document.images].map((img) => img.decode().catch(() => {})));
  return null;
}

type Size = { readonly width: number; readonly height: number };

/** Runs in the page: widens it until nothing drawn sticks out to the right, and returns the CSS size of everything drawn. */
async function fit(padding: number): Promise<Size> {
  const page = document.getElementById("page")!;
  for (let i = 0; i < 3 && page.scrollWidth > page.clientWidth; i++) page.style.width = `${page.scrollWidth + padding}px`;
  // Charts redraw at the new width on the next frame.
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  return { width: page.scrollWidth, height: page.scrollHeight };
}

/** Chat apps take a picture at most 20 times as long as it is wide, either way; white margins pad a longer one to that. */
const framed = ({ width, height }: Size): Size => ({ width: Math.max(width, Math.ceil(height / 20)), height: Math.max(height, Math.ceil(width / 20)) });

function limitProblem({ width, height }: Size): string | null {
  if (width + height <= 10_000) return null;
  const fix = width > height ? "Split the wide formula, table or diagram into narrower parts." : "Make it shorter.";
  return `The picture would be ${width}x${height} pixels, over what chat apps accept (width plus height at most 10,000). ${fix}`;
}

async function finish(shot: Buffer, scale: number, area: Size): Promise<Rendered> {
  const taken = await sharp(shot).metadata();
  if ((taken.width ?? 0) < area.width * scale || (taken.height ?? 0) < area.height * scale) {
    return { kind: "failed", problem: `Only ${taken.width}x${taken.height} of the ${area.width * scale}x${area.height * scale} pixels drawn could be captured. Make the picture smaller.` };
  }
  const pad = PADDING * scale;
  const { data, info } = await sharp(shot).trim({ background: "#ffffff", threshold: 1 }).toBuffer({ resolveWithObject: true });
  const size = framed({ width: info.width + 2 * pad, height: info.height + 2 * pad });
  const [x, y] = [size.width - info.width, size.height - info.height];
  const margins = { left: Math.floor(x / 2), right: Math.ceil(x / 2), top: Math.floor(y / 2), bottom: Math.ceil(y / 2) };
  let png = await sharp(data).extend({ ...margins, background: "#ffffff" }).png({ compressionLevel: 9 }).toBuffer();
  if (png.length > MAX_BYTES) png = await sharp(png).png({ palette: true, compressionLevel: 9 }).toBuffer();
  const problem = limitProblem(size) ?? (png.length > MAX_BYTES ? "The picture is over 1 MB. Make it shorter or simpler." : null);
  return problem ? { kind: "failed", problem } : { kind: "ok", png, ...size };
}

async function render(markdown: string): Promise<Rendered> {
  const page = pageFor(markdown);
  if (typeof page === "string") return { kind: "failed", problem: page };
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ executablePath: BROWSER, args: ["--disable-dev-shm-usage"] });
    const context = await browser.newContext({ viewport: { width: WIDTH, height: 800 }, deviceScaleFactor: SCALE, serviceWorkers: "block" });
    const outside: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === ORIGIN && url.pathname === "/") return route.fulfill({ body: page.html, contentType: "text/html; charset=utf-8" });
      const font = /^\/fonts\/(KaTeX_[A-Za-z0-9-]+\.woff2)$/.exec(url.pathname)?.[1];
      const file = url.origin !== ORIGIN ? undefined : font ? `katex/dist/fonts/${font}` : ASSETS.get(url.pathname);
      if (file) return route.fulfill({ path: fileURLToPath(new URL(file, MODULES)) });
      outside.push(url.href);
      return route.abort("blockedbyclient");
    });
    const tab = await context.newPage();
    await tab.goto(`${ORIGIN}/`);
    const problem = await tab.evaluate(draw, { drawings: page.drawings, font: FONT });
    if (problem) return { kind: "failed", problem };
    if (outside.length > 0) {
      return { kind: "failed", problem: `The picture tried to load ${outside[0]}. A picture can use only its own text and drawings, so remove that image or file.` };
    }
    const area = await tab.evaluate(fit, PADDING);
    const sizeAt = (scale: number) => framed({ width: area.width * scale, height: area.height * scale });
    const shot = SHOTS.find((s) => !limitProblem(sizeAt(s.scale)));
    if (!shot) return { kind: "failed", problem: limitProblem(sizeAt(SHOTS.at(-1)!.scale))! };
    await tab.setViewportSize(area);
    return await finish(await tab.screenshot({ type: "png", scale: shot.mode, animations: "disabled", caret: "hide" }), shot.scale, area);
  } catch (err) {
    return { kind: "failed", problem: `Rendering failed: ${messageOf(err)}` };
  } finally {
    await browser?.close();
  }
}

async function main(args: readonly string[]): Promise<number> {
  const [input, output] = args;
  if (args.length !== 2 || !output.toLowerCase().endsWith(".png")) {
    console.error("Usage: render <input.md> <output.png>. Use - as the input to read Markdown from stdin.");
    return 2;
  }
  let markdown = "";
  try {
    if (input !== "-") markdown = readFileSync(input, "utf8");
    else for await (const chunk of process.stdin.setEncoding("utf8")) markdown += chunk;
  } catch {
    console.error(`Could not read ${input}.`);
    return 1;
  }
  const result = await render(markdown);
  if (result.kind === "failed") {
    console.error(result.problem);
    return 1;
  }
  writeFileSync(output, result.png);
  console.log(`Saved ${output}: ${result.width}x${result.height} pixels, ${Math.ceil(result.png.length / 1024)} KB. Send it with send_file.`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Exiting also makes Playwright kill the browser and remove its profile.
  const deadline = setTimeout(() => {
    process.stderr.write(`Rendering took longer than ${TIMEOUT_MS / 1000} s and was stopped. Make the input shorter or simpler.\n`, () => process.exit(1));
  }, TIMEOUT_MS);
  process.exitCode = await main(process.argv.slice(2));
  clearTimeout(deadline);
}

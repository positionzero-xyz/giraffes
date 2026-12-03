# Box

One small Linux machine per person for "bring your own subscription". It runs the unmodified Claude Code CLI signed in to the
person's own Claude account and answers the Worker over HTTP. The contract is
[`app/docs/design/BOX.md`](../app/docs/design/BOX.md).

## Contents

- `src/main.ts` starts the server on port 8789. It refuses to start without `BOX_TOKEN`, `HOME`, `CLAUDE_CONFIG_DIR` and
  `BOX_STATE_DIR`, because an erase empties the first two.
- `src/server.ts` serves `GET /health`, `POST /parse`, `POST /agent`, `POST /erase` and the sign-in routes. `src/erase.ts`
  holds what an erase removes and keeps, and the box's record of its erases. `src/auth.ts` checks the bearer token and
  sign-in tickets. `src/signin.html` is the page a person opens from the sign-in link.
- `src/claude.ts` runs one `claude -p` turn. `app/dev/bridge.ts` serves the same turn locally without auth. When
  `main.ts` finds at start that bubblewrap can start a sandbox, the person's own turns get Bash, Read, Write, Edit, Glob and
  Grep in `$HOME/work`, and turns with the web policy also get a headless browser (Playwright MCP) walled off by bubblewrap.
  `src/browser-guard.ts` is a SOCKS5 proxy inside the browser's server that every connection the browser opens goes through.
  It resolves each host once, refuses it unless every answer is a public address, and connects only to those answers, so a
  redirect, a sub-request, WebRTC or a name that resolves to loopback or a private network can't lead back into the box.
  `GET /health` reports it as `tools`. Docker's default seccomp filter stops bubblewrap, so the box turns its tools off there.
  Fly Machines are expected to have no such filter (not yet checked on Fly). Run with `--security-opt seccomp=unconfined` to
  get tools locally.
- `src/render.ts` is the `render <input.md> <output.png>` command those turns run from Bash, so a formula, chart, diagram
  or table reaches LINE and Telegram as a picture. It draws Markdown with `$...$` and `$$...$$` math (KaTeX through VS Code's
  markdown-it plugin), ` ```mermaid ` diagrams, ` ```chart ` blocks of Chart.js JSON and tables, 600 CSS px wide at scale 2,
  with the same headless browser inside Bash's sandbox. A wider formula, table or diagram widens the page so the picture
  holds all of it, and a picture over chat apps' size limit at scale 2 is taken at scale 1 or refused. The page loads only the KaTeX, Mermaid and Chart.js files in the
  image and aborts every other request. Bad input, a picture too large for chat apps and a render past 30 s each end in a
  plain error. The Dockerfile copies only the Mermaid and Chart.js browser bundles out of the dev dependencies.
- `Dockerfile` builds the image from this directory: `docker build -t giraffes-box:mvp box`. `entrypoint.sh` runs
  `lockdown.sh` as root, then drops to `agent` (uid 1001) and starts the server. `lockdown.sh` creates `/data/home` (`HOME`),
  `/data/claude` (`CLAUDE_CONFIG_DIR`) and `/data/box-state` (`BOX_STATE_DIR`) on the volume and hands them to `agent`. It
  then takes away `agent`'s write access everywhere else but `/tmp`, including the tmpfs mounts the host adds, and exits
  non-zero if any such place is left, so the box never writes where an erase doesn't reach.
- `up.sh <name> <host-port> <data-dir> [--mock [--script <script-file>]]` runs the image locally with `BOX_TOKEN` from the environment.
  `--mock` runs `mock-api.mjs` inside the box and signs the CLI in with a fake API key pointed at it, with every Anthropic host
  resolved to loopback, so `/parse` answers without a real model. A script file such as
  `{"calls":[{"name":"remember","input":{"note":"Lives in Chiang Mai."}}],"text":"Noted."}` seeds `mock-script.json` in a dump
  folder `up.sh` creates when needed, so tests can replace that copy while the box runs and make the mock call Giraffe's tools in
  order before its text answer; `MOCK_DUMPS=<host-dir>` chooses that folder and keeps the raw requests for inspection.
- `push.sh <fly-app>` builds for linux/amd64 and pushes `registry.fly.io/<fly-app>:<git short sha>`. It refuses when `box/`
  has uncommitted changes. Log docker in to `registry.fly.io` first.
- `node test/tools-image.mjs <image> [check...]` runs the image with tools on, plants a fake sign-in, and drives `/agent` with
  scripted tool calls: a script run, a browser page, a public page on its own Docker network whose redirects, names,
  sub-requests and WebRTC all lead back to loopback (`browserPrivate`), a cookie that must not outlive its turn
  (`browserFresh`), a person taking over the browser and handing it back (`browserTakeover`), every credential-read trick,
  files planted for the next turn, a session message from a script, a group turn, an erase after a locked folder, rendered
  pictures sent with `send_file` (`render`, which saves them to `EVIDENCE_DIR` when set), and (`memory`) peak memory loading
  a heavy page.
  `SECCOMP=default` keeps Docker's filter, where the box must turn its tools off.
- `npm test` runs `test/*.test.ts` against `test/fake-claude.mjs`, and `agent.test.ts` and `erase.test.ts` against the
  pinned CLI and `mock-api.mjs` on free ports chosen per run. It needs Node 24; the CLI tests skip until `npm ci` has run here.

`package.json` and `package-lock.json` pin Claude Code. The lockfile is generated on Linux so npm sees the `libc` fields and
installs only the glibc binary.

## Pins

| Part | Version | Source |
| --- | --- | --- |
| Base image | `node:24-bookworm-slim@sha256:c86ecead…920c` (Node 24.22.2) | Docker Hub |
| Claude Code | 2.1.316, `sha512-i3BpzyDkcCPnsa0CSkWgxGPs7WMsyqDkxkqT0SDxyEC5XMIxEmcUmluWRHG9VSeBY8Vyv+l9X34JvJ/Bj54nBQ==` | npm `@anthropic-ai/claude-code` |
| Claude Code binary | 2.1.316, `sha512-RQDM6N285IjNKcmlPRriayNzpTkEJreAw5/vBU+V0R3qljkQ5z6/pSbzcVUAXvasoOlvub0RIma3NWvSuZA8Cg==` | npm `@anthropic-ai/claude-code-linux-x64` |
| Playwright MCP | 0.0.86, `sha512-4SL9OSINmik3+EObCYJIxH8BkhcqqGU6CM8XIgztW015iBVR9WR6Q0xF180Ery+xuEVyyK5r6nC2bOg3zjgCoA==` | npm `@playwright/mcp` |
| Browser | Chrome for Testing headless shell 159.0.8154.6 (Playwright build 1255) | installed by Playwright MCP 0.0.86 |
| Sandbox | bubblewrap 0.8.0, socat 1.7.4.4 | Debian bookworm |
| Renderer | KaTeX 0.19.1, markdown-it 15.0.3, `@vscode/markdown-it-katex` 1.1.2, Mermaid 12.3.0 and Chart.js 4.6.1 (their minified browser bundles only) | npm, integrity in `package-lock.json` |

The image is 1.73 GB on disk and 494 MB as a gzipped `docker save` (839 MB and 240 MB before the browser). The Claude Code
binary is 314 MB of that, the headless browser 282 MB, and its system libraries and fonts most of the rest.

## Measurements

The spike in commit `0446308` measured the CLI with an instant mock model on Docker Desktop (WSL2, 12 CPUs). A `claude -p`
turn peaks at about 195 MiB whatever the prompt size, spends about 290 ms of CPU, and takes about 285 ms end to end through
the bridge. `docker start` to listening took about 280 ms. The scripts and the Chromium numbers are in that commit.

With the browser, a turn that loads `https://www.lazada.co.th/` and snapshots it peaks at 608 to 614 MiB for the whole box
(cgroup `memory.peak`, three runs, `--memory 2g` with no swap, no OOM kill), and `https://www.agoda.com/th-th/` at 596 MiB.
The box has 2 GB.

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const BOX_BROWSER = "/usr/local/bin/chrome-headless-shell";

/** The headless Chromium the image installs, or the one Playwright downloaded on this machine. */
export function findBrowser(): string | undefined {
  if (process.env.RENDER_BROWSER) return process.env.RENDER_BROWSER;
  if (existsSync(BOX_BROWSER)) return BOX_BROWSER;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? "", "ms-playwright") : join(homedir(), ".cache", "ms-playwright"));
  for (const build of existsSync(root) ? readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell-")) : []) {
    for (const dir of readdirSync(join(root, build))) {
      const bin = join(root, build, dir, process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell");
      if (existsSync(bin)) return bin;
    }
  }
  return undefined;
}

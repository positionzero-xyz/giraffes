import { readFileSync } from "node:fs";
import { allowsBrowserUrl, allowsModelQuery, publicUrl, type WebPolicy } from "./web.ts";

// Claude Code blocks a PreToolUse call when its command exits with status 2.
process.exitCode = 2;
let refusal = "Use a short public search query without personal details, or fetch a public URL the person sent in this message.";
try {
  const policy: WebPolicy = JSON.parse(process.env.GIRAFFE_WEB_POLICY ?? "");
  const { tool_name, tool_input } = JSON.parse(readFileSync(0, "utf8"));
  if (tool_name === "WebSearch" && typeof tool_input.query === "string"
    && tool_input.allowed_domains === undefined && tool_input.blocked_domains === undefined
    && allowsModelQuery(tool_input.query, policy.privateTerms)) {
    process.exitCode = 0;
  }
  if (tool_name === "WebFetch" && typeof tool_input.url === "string") {
    const url = publicUrl(tool_input.url);
    if (url && policy.links.some((link) => publicUrl(link)?.href === url.href)) process.exitCode = 0;
  }
  if (tool_name === "mcp__browser__browser_navigate") {
    refusal = "Open only public http or https pages, and keep the person's private details out of the address.";
    if (typeof tool_input.url === "string" && allowsBrowserUrl(tool_input.url, policy.privateTerms)) process.exitCode = 0;
  }
} catch {
  // Unreadable policy or tool input leaves the call denied.
}
if (process.exitCode === 0) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }));
} else {
  process.stderr.write(refusal);
}

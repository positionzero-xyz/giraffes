import { graphemes, type TextSpan } from "../domain";

type Inline =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bold" | "italic"; readonly children: readonly Inline[] }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly label: readonly Inline[]; readonly url: string };

export type FormattedText = { readonly html: string; readonly plain: string };

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttribute = (text: string): string => escapeHtml(text).replace(/"/g, "&quot;");
const whitespace = (char: string | undefined): boolean => char !== undefined && /\s/u.test(char);
const punctuation = (char: string | undefined): boolean => char !== undefined && /[\p{P}\p{S}]/u.test(char);
const alphanumeric = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{M}\p{N}]/u.test(char);
const before = (text: string, at: number): string | undefined => text.slice(0, at).match(/.$/su)?.[0];
const after = (text: string, at: number): string | undefined => text.slice(at).match(/^./su)?.[0];

type Delimiter = "**" | "*" | "_";

function insideBefore(text: string, at: number, delimiter: Delimiter): string | undefined {
  let end = at;
  while (delimiter[0] === "*" && end > 0 && text[end - 1] === delimiter[0]) end--;
  return before(text, end);
}

/** Emphasis is a word-edge marker: space or punctuation outside, a letter or number inside. */
function opens(text: string, at: number, delimiter: Delimiter): boolean {
  const prior = before(text, at);
  const next = after(text, at + delimiter.length);
  if (next === undefined || whitespace(next) || !alphanumeric(next) || prior === delimiter[0]) return false;
  return prior === undefined || whitespace(prior) || punctuation(prior);
}

function closes(text: string, at: number, delimiter: Delimiter): boolean {
  const prior = insideBefore(text, at, delimiter);
  const next = after(text, at + delimiter.length);
  if (prior === undefined || whitespace(prior) || !alphanumeric(prior)) return false;
  return next === undefined || whitespace(next) || punctuation(next);
}

type ParseResult = { readonly nodes: readonly Inline[]; readonly end: number; readonly closed: boolean };

function linkAt(text: string, start: number): { readonly end: number; readonly label: string; readonly url: string; readonly raw: string } | null {
  const labelEnd = text.indexOf("]", start + 1);
  if (labelEnd === -1 || text[labelEnd + 1] !== "(") return null;
  let depth = 1;
  for (let i = labelEnd + 2; i < text.length; i++) {
    const char = text[i];
    if (char === undefined || whitespace(char) || /[\p{Cc}\p{Cf}]/u.test(char)) return null;
    if (char === "(") depth++;
    if (char !== ")") continue;
    depth--;
    if (depth !== 0) continue;
    const end = i + 1;
    const label = text.slice(start + 1, labelEnd);
    const url = text.slice(labelEnd + 2, i);
    return label.length === 0 || url.length === 0 ? null : { end, label, url, raw: text.slice(start, end) };
  }
  return null;
}

function httpUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function bareUrlEnd(text: string, at: number): number | null {
  const start = text.slice(at, at + 8).toLowerCase();
  if (!start.startsWith("http://") && !start.startsWith("https://")) return null;
  const prior = before(text, at);
  if (prior !== undefined && !whitespace(prior) && !punctuation(prior)) return null;
  const raw = /^https?:\/\/[^\s<>()"']+/iu.exec(text.slice(at))?.[0];
  if (raw === undefined) return null;
  const url = raw.replace(/[.,;!?*]+$/u, "");
  return url.length === 0 ? null : at + url.length;
}

function parseInline(text: string, start = 0, closing?: Delimiter, depth = 0): ParseResult {
  const nodes: Inline[] = [];
  let at = start;
  let textStart = start;
  const flush = (until: number) => {
    if (until > textStart) nodes.push({ kind: "text", text: text.slice(textStart, until) });
  };

  while (at < text.length) {
    if (closing !== undefined && text.startsWith(closing, at) && closes(text, at, closing)) {
      flush(at);
      return { nodes, end: at + closing.length, closed: true };
    }

    if (text[at] === "`") {
      const end = text.indexOf("`", at + 1);
      if (end !== -1) {
        flush(at);
        nodes.push({ kind: "code", text: text.slice(at + 1, end) });
        at = end + 1;
        textStart = at;
        continue;
      }
    }

    if (text[at] === "[") {
      const link = linkAt(text, at);
      if (link !== null) {
        flush(at);
        const url = httpUrl(link.url);
        nodes.push(url === null
          ? { kind: "text", text: link.raw }
          : { kind: "link", label: [{ kind: "text", text: link.label }], url });
        at = link.end;
        textStart = at;
        continue;
      }
    }

    const urlEnd = bareUrlEnd(text, at);
    if (urlEnd !== null) {
      flush(at);
      nodes.push({ kind: "text", text: text.slice(at, urlEnd) });
      at = urlEnd;
      textStart = at;
      continue;
    }

    const delimiter: Delimiter | null = text.startsWith("**", at) ? "**" : text[at] === "*" ? "*" : text[at] === "_" ? "_" : null;
    if (delimiter !== null && depth < 20 && opens(text, at, delimiter)) {
      const inner = parseInline(text, at + delimiter.length, delimiter, depth + 1);
      flush(at);
      if (inner.closed) {
        nodes.push({ kind: delimiter === "**" ? "bold" : "italic", children: inner.nodes });
      } else {
        nodes.push({ kind: "text", text: delimiter }, ...inner.nodes);
      }
      at = inner.end;
      textStart = at;
      continue;
    }

    at++;
  }

  flush(text.length);
  return { nodes, end: text.length, closed: false };
}

function htmlInline(nodes: readonly Inline[]): string {
  return nodes.map((node) => {
    switch (node.kind) {
      case "text":
        return escapeHtml(node.text);
      case "bold":
        return `<b>${htmlInline(node.children)}</b>`;
      case "italic":
        return `<i>${htmlInline(node.children)}</i>`;
      case "code":
        return `<code>${escapeHtml(node.text)}</code>`;
      case "link":
        return `<a href="${escapeAttribute(node.url)}">${htmlInline(node.label)}</a>`;
    }
  }).join("");
}

function plainInline(nodes: readonly Inline[]): string {
  return nodes.map((node) => {
    switch (node.kind) {
      case "text":
      case "code":
        return node.text;
      case "bold":
      case "italic":
        return plainInline(node.children);
      case "link": {
        const label = plainInline(node.label);
        return label === node.url ? node.url : `${label} (${node.url})`;
      }
    }
  }).join("");
}

const fence = (line: string): boolean => /^ {0,3}```/.test(line);

function formatWholeMarkdown(markdown: string): FormattedText {
  const lines = markdown.split("\n");
  const html: string[] = [];
  const plain: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at];
    if (fence(line)) {
      const code: string[] = [];
      at++;
      while (at < lines.length && !fence(lines[at])) {
        code.push(lines[at]);
        at++;
      }
      const text = code.join("\n");
      html.push(`<pre>${escapeHtml(text)}</pre>`);
      plain.push(text);
      continue;
    }
    const list = /^(\s*)(-|\d+\.)\s+(.*)$/.exec(line);
    const prefix = list === null ? "" : `${list[1]}${list[2] === "-" ? "•" : list[2]} `;
    const body = list === null ? line : list[3];
    const nodes = parseInline(body).nodes;
    html.push(`${escapeHtml(prefix)}${htmlInline(nodes)}`);
    plain.push(`${prefix}${plainInline(nodes)}`);
  }
  return { html: html.join("\n"), plain: plain.join("\n") };
}

function markdownRanges(text: string, ranges: readonly TextSpan[]): readonly TextSpan[] {
  const clean = ranges
    .map(({ start, length }) => {
      const from = Math.max(0, Math.min(text.length, start));
      return { start: from, end: Math.max(from, Math.min(text.length, start + length)) };
    })
    .filter(({ start, end }) => end > start)
    .sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const range of clean) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged.map(({ start, end }) => ({ start, length: end - start }));
}

/**
 * The small Markdown subset a model may write, rendered for Telegram HTML and for a plain-text channel.
 * With `only`, only those spans are model-written Markdown; everything around them is code-written and literal.
 */
export function formatMarkdown(markdown: string, only?: readonly TextSpan[]): FormattedText {
  if (only === undefined) return formatWholeMarkdown(markdown);
  const ranges = markdownRanges(markdown, only);
  if (ranges.length === 1 && ranges[0].start === 0 && ranges[0].length === markdown.length) return formatWholeMarkdown(markdown);
  const html: string[] = [];
  const plain: string[] = [];
  let at = 0;
  for (const range of ranges) {
    html.push(escapeHtml(markdown.slice(at, range.start)));
    plain.push(markdown.slice(at, range.start));
    const formatted = formatWholeMarkdown(markdown.slice(range.start, range.start + range.length));
    html.push(formatted.html);
    plain.push(formatted.plain);
    at = range.start + range.length;
  }
  html.push(escapeHtml(markdown.slice(at)));
  plain.push(markdown.slice(at));
  return { html: html.join(""), plain: plain.join("") };
}

function hardParts(text: string, maxChars: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (const unit of graphemes(text)) {
    if (current.length + unit.length > maxChars && current.length > 0) {
      parts.push(current);
      current = "";
    }
    current += unit;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function packed(parts: readonly string[], separator: string, maxChars: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const part of parts) {
    if (part.length > maxChars) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
      out.push(...hardParts(part, maxChars));
    } else if (current.length === 0) {
      current = part;
    } else if (current.length + separator.length + part.length <= maxChars) {
      current += separator + part;
    } else {
      out.push(current);
      current = part;
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

function markdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  const flush = () => {
    if (current.length > 0) blocks.push(current.join("\n"));
    current = [];
  };
  for (const line of text.split("\n")) {
    const isFence = fence(line);
    if (!inFence && !isFence && line.trim() === "") {
      flush();
      continue;
    }
    current.push(line);
    if (isFence) inFence = !inFence;
  }
  flush();
  return blocks;
}

/** Splits on blank lines where possible; single overlong blocks fall back to lines, then graphemes. */
export function splitAtParagraphs(text: string, maxChars: number): readonly string[] {
  if (text.length <= maxChars) return [text];
  const pieces: string[] = [];
  for (const block of markdownBlocks(text)) {
    pieces.push(...(block.length <= maxChars ? [block] : packed(block.split("\n"), "\n", maxChars)));
  }
  return packed(pieces, "\n\n", maxChars);
}

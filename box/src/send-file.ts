import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import sharp from "sharp";

const MAX_BYTES = 1_000_000;
const TYPES = {
  png: "image/png", jpg: "image/jpeg", webp: "image/webp", pdf: "application/pdf",
  csv: "text/csv", txt: "text/plain", html: "text/html", zip: "application/zip",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
} as const;
type Format = keyof typeof TYPES;

export type SendFile = { readonly fileName: string; readonly mimeType: (typeof TYPES)[Format]; readonly data: string; readonly caption?: string };
type Result = { readonly kind: "ok"; readonly file: SendFile } | { readonly kind: "refused"; readonly problem: string };

const badPath = "Choose a regular file inside the workspace. Symlinks and parent traversal are refused.";
const tooLarge = "This file is over 1 MB. Make a smaller file and try again.";
const badType = "Choose PNG, JPEG, WebP, PDF, CSV, XLSX, DOCX, TXT, HTML or ZIP. The file contents must match a supported format.";

function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== "" && local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

function workspaceBytes(workspace: string, input: string): Buffer | string {
  if (input.split(/[\\/]/).includes("..")) return badPath;
  const target = resolve(workspace, input);
  if (!inside(workspace, target)) return badPath;
  const files: number[] = [];
  try {
    if (lstatSync(workspace).isSymbolicLink()) return badPath;
    const root = join(realpathSync(dirname(workspace)), basename(workspace));
    const parts = relative(workspace, target).split(sep);
    let path = root;
    if (process.platform === "linux") {
      const fd = openSync(workspace, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      files.push(fd);
      path = "/proc/self/fd/" + fd;
      if (realpathSync(path) !== root) return badPath;
    }
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const last = index === parts.length - 1;
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !(last ? stat.isFile() : stat.isDirectory())) return badPath;
      if (process.platform === "linux" || last) {
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
          (last ? (constants.O_NONBLOCK ?? 0) : constants.O_DIRECTORY));
        files.push(fd);
        // Walk from the open directory on Linux so a renamed parent can't be swapped for a symlink.
        if (process.platform === "linux") path = "/proc/self/fd/" + fd;
      }
    }
    const fd = files.at(-1);
    if (fd === undefined || !inside(root, realpathSync(path))) return badPath;
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return badPath;
    if (stat.size > MAX_BYTES) return tooLarge;
    const bytes = Buffer.alloc(Math.min(stat.size + 1, MAX_BYTES + 1));
    let n = 0;
    while (n < bytes.length) {
      const read = readSync(fd, bytes, n, bytes.length - n, n);
      if (read === 0) break;
      n += read;
    }
    if (n > MAX_BYTES) return tooLarge;
    if (n !== stat.size) return "The file changed while being read. Finish writing it and try again.";
    return bytes.subarray(0, n);
  } catch {
    return badPath;
  } finally {
    for (const fd of files.reverse()) closeSync(fd);
  }
}

function zipFormat(bytes: Buffer): Format | null {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) return null;
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  if (bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count || start + bytes.readUInt32LE(end + 12) !== end) return null;
  const names = new Set<string>();
  let at = start;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || bytes.readUInt32LE(at) !== 0x02014b50) return null;
    const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
    const next = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    if (next > end || local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50) return null;
    names.add(bytes.toString("utf8", at + 46, nameEnd));
    at = next;
  }
  if (at !== end) return null;
  if (names.has("[Content_Types].xml")) {
    if (names.has("xl/workbook.xml")) return "xlsx";
    if (names.has("word/document.xml")) return "docx";
  }
  return "zip";
}

function isCsv(text: string): boolean {
  let expected = 0;
  let rows = 0;
  let columns = 1;
  let field: "start" | "plain" | "quoted" | "closed" = "start";
  for (let i = 0; i <= text.length; i++) {
    const c = i === text.length ? "\n" : text[i];
    if (field === "quoted") {
      if (c === '"' && text[i + 1] === '"') i++;
      else if (c === '"') field = "closed";
      continue;
    }
    if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      if (columns < 2 || (expected !== 0 && columns !== expected)) return false;
      expected = columns;
      columns = 1;
      rows++;
      field = "start";
    } else if (c === ",") {
      columns++;
      field = "start";
    } else if (c === '"' && field === "start") {
      field = "quoted";
    } else if (c === '"' || field === "closed") {
      return false;
    } else {
      field = "plain";
    }
  }
  return field !== "quoted" && rows >= 2;
}

function formatOf(bytes: Buffer): Format | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "jpg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (bytes.toString("ascii", 0, 5) === "%PDF-") return bytes.lastIndexOf("%%EOF") >= Math.max(5, bytes.length - 1024) ? "pdf" : null;
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5)) return zipFormat(bytes);
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes).trim();
    if (!text || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) || /^(?:#!|<\?xml|<svg\b|GIF8[79]a)/i.test(text)) return null;
    if (/^<(?:!doctype\s+html\b|html\b|head\b|body\b|div\b|script\b|style\b|p\b)/i.test(text)) return "html";
    return isCsv(text) ? "csv" : "txt";
  } catch {
    return null;
  }
}

export async function readSendFile(workspace: string, path: string, caption?: string): Promise<Result> {
  let bytes = workspaceBytes(workspace, path);
  if (typeof bytes === "string") return { kind: "refused", problem: bytes };
  let format = formatOf(bytes);
  if (format === null) return { kind: "refused", problem: badType };
  if (format === "png" || format === "jpg" || format === "webp") {
    try {
      const image = sharp(bytes, { limitInputPixels: 25_000_000, failOn: "error" });
      const { width, height } = await image.metadata();
      if (!width || !height || width + height > 10_000 || Math.max(width, height) > 20 * Math.min(width, height)) {
        return { kind: "refused", problem: "Use an image whose width and height add up to at most 10,000 pixels and whose aspect ratio is at most 20:1." };
      }
      if (format === "webp") {
        bytes = await image.resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true }).flatten({ background: "white" }).jpeg({ quality: 82 }).toBuffer();
        format = "jpg";
      } else {
        await image.stats();
      }
    } catch {
      return { kind: "refused", problem: "The image could not be opened. Save a valid PNG, JPEG or WebP and try again." };
    }
  }
  if (bytes.length > MAX_BYTES) return { kind: "refused", problem: tooLarge };
  const stem = basename(path, extname(path)).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 100) || "file";
  return {
    kind: "ok",
    file: {
      fileName: stem + "." + format, mimeType: TYPES[format], data: bytes.toString("base64"),
      ...(caption?.trim() ? { caption: [...caption.trim()].slice(0, 512).join("") } : {}),
    },
  };
}

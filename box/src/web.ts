export type WebPolicy = { readonly privateTerms: readonly string[]; readonly links: readonly string[] };

const QUERY_MAX_WORDS = 12;
const QUERY_MAX_BYTES = 100;
const QUERY_WORDS = new Intl.Segmenter("en", { granularity: "word" });
const URL_SCHEME = /\b(?:https?|ftp|data|mailto|tel|sms|javascript|file):|[a-z][a-z\d+.-]*:\/\//iu;
const URL_HOST = /[\p{L}\p{N}][\p{L}\p{M}\p{N}-]*[.。]\p{L}[\p{L}\p{M}]|\b(?:\d{1,3}\.){3}\d{1,3}\b/u;
const PHONE_LIKE = /\p{Nd}(?:[\s+\p{Pd}().\/]*\p{Nd}){5}/u;
const OBFUSCATED_EMAIL = /[\p{L}\p{M}\p{N}._%+-]\s*(?:\[at\]|\(at\))\s*[\p{L}\p{M}\p{N}-]+\s*(?:\[dot\]|\(dot\))\s*\p{L}/u;

function normalizePrivateText(text: string): string {
  // Lowercase first to expand capital sharp s, then fold each code point so final sigma compares like other sigmas.
  // Unicode keeps dotless i distinct and folds Cherokee to uppercase.
  const folded = text.normalize("NFKC").toLowerCase().replace(/[^\u0131]/gu, (character) => {
    const upper = character.toUpperCase();
    return /\p{Script=Cherokee}/u.test(character) ? upper : upper.toLowerCase();
  });
  return folded.replace(/\p{Cf}/gu, "").normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function allowsModelQuery(query: string, privateTerms: readonly string[]): boolean {
  if (query.length > QUERY_MAX_BYTES || new TextEncoder().encode(query).length > QUERY_MAX_BYTES) return false;

  const normalized = normalizePrivateText(query);
  if (normalized.includes("@") || URL_SCHEME.test(normalized) || URL_HOST.test(normalized)
    || PHONE_LIKE.test(normalized) || OBFUSCATED_EMAIL.test(normalized)) return false;

  const words = Array.from(QUERY_WORDS.segment(query.normalize("NFKC"))).filter((part) => part.isWordLike).length;
  if (words === 0 || words > QUERY_MAX_WORDS) return false;

  return !mentionsPrivateTerm(normalized, privateTerms);
}

function mentionsPrivateTerm(normalized: string, privateTerms: readonly string[]): boolean {
  return privateTerms.some((term) => {
    const privateText = normalizePrivateText(term);
    return privateText.length > 0 && normalized.includes(privateText);
  });
}

/** A public page the browser may open: no private hosts, and none of the person's private words anywhere in the address. */
export function allowsBrowserUrl(raw: string, privateTerms: readonly string[]): boolean {
  const url = publicUrl(raw);
  if (!url) return false;
  let text = url.href;
  try {
    text = decodeURIComponent(text.replaceAll("+", " "));
  } catch {}
  return !mentionsPrivateTerm(normalizePrivateText(text), privateTerms);
}

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".onion"];

export function publicUrl(raw: string): URL | null {
  const url = URL.parse(raw);
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) return null;
  const host = url.hostname;
  if (!host.includes(".") || host.endsWith(".") || /^[\d.]+$/.test(host) || PRIVATE_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s))) return null;
  return url;
}

import { describe, expect, test } from "vitest";
import { formatMarkdown, splitAtParagraphs } from "../src/channels/markdown";

describe("Markdown subset conversion", () => {
  test("bold becomes a Telegram bold tag and plain text drops the markers", () => {
    expect(formatMarkdown("It is **important** today.")).toEqual({
      html: "It is <b>important</b> today.",
      plain: "It is important today.",
    });
  });

  test("star and underscore italics become italic tags", () => {
    expect(formatMarkdown("*softly* and _gently_").html).toBe("<i>softly</i> and <i>gently</i>");
    expect(formatMarkdown("*softly* and _gently_").plain).toBe("softly and gently");
  });

  test("inline code becomes a code tag and keeps its contents literal", () => {
    expect(formatMarkdown("Run `npm test && npm run typecheck`.")).toEqual({
      html: "Run <code>npm test &amp;&amp; npm run typecheck</code>.",
      plain: "Run npm test && npm run typecheck.",
    });
  });

  test("a fenced code block becomes preformatted text without parsing inside it", () => {
    expect(formatMarkdown("Try this:\n```ts\nif (a < b && c > d) {\n  **not bold**\n}\n```\nDone.")).toEqual({
      html: "Try this:\n<pre>if (a &lt; b &amp;&amp; c &gt; d) {\n  **not bold**\n}</pre>\nDone.",
      plain: "Try this:\nif (a < b && c > d) {\n  **not bold**\n}\nDone.",
    });
  });

  test("an https link becomes an anchor, and plain text keeps the address readable", () => {
    expect(formatMarkdown("See [the docs](https://example.com/docs).").html).toBe('See <a href="https://example.com/docs">the docs</a>.');
    expect(formatMarkdown("See [the docs](https://example.com/docs).").plain).toBe("See the docs (https://example.com/docs).");
    expect(formatMarkdown("[https://example.com](https://example.com)").plain).toBe("https://example.com");
  });

  test("a javascript link stays plain text in both renderings", () => {
    const text = "Do not open [this](javascript:alert(1)) now";
    expect(formatMarkdown(text).html).toBe(text);
    expect(formatMarkdown(text).plain).toBe(text);
  });

  test("dash and numbered list lines become readable text lines", () => {
    expect(formatMarkdown("- one\n- **two**\n1. three")).toEqual({
      html: "• one\n• <b>two</b>\n1. three",
      plain: "• one\n• two\n1. three",
    });
  });

  test("text angle brackets and ampersands are escaped in HTML and untouched in plain text", () => {
    expect(formatMarkdown("1 < 2 & 3 > 2")).toEqual({
      html: "1 &lt; 2 &amp; 3 &gt; 2",
      plain: "1 < 2 & 3 > 2",
    });
  });

  test("raw HTML is shown as text, not used as markup", () => {
    expect(formatMarkdown("<b>not markup</b>").html).toBe("&lt;b&gt;not markup&lt;/b&gt;");
  });

  test("Thai letters, vowels and tone marks are unchanged", () => {
    const text = "สวัสดีค่ะ คุณก้อง **พรุ่งนี้**";
    expect(formatMarkdown(text)).toEqual({ html: "สวัสดีค่ะ คุณก้อง <b>พรุ่งนี้</b>", plain: "สวัสดีค่ะ คุณก้อง พรุ่งนี้" });
  });

  test("nested emphasis stays nested and unclosed bold stays literal", () => {
    expect(formatMarkdown("**outer **inner** end**").html).toBe("<b>outer <b>inner</b> end</b>");
    expect(formatMarkdown("**bold *italic***").html).toBe("<b>bold <i>italic</i></b>");
    expect(formatMarkdown("**unclosed").html).toBe("**unclosed");
    expect(formatMarkdown("**unclosed").plain).toBe("**unclosed");
  });
});

describe("splitAtParagraphs", () => {
  test("packs paragraphs up to the limit and splits at blank lines", () => {
    expect(splitAtParagraphs("one\n\ntwo\n\nthree", 9)).toEqual(["one\n\ntwo", "three"]);
  });

  test("splits an overlong paragraph between its lines before cutting graphemes", () => {
    expect(splitAtParagraphs("aaaa\nbbbb\ncccc", 7)).toEqual(["aaaa", "bbbb", "cccc"]);
    expect(splitAtParagraphs("กำลังทดสอบ", 4).every((part) => part.length <= 4)).toBe(true);
  });

  test("blank lines inside a fenced code block are not paragraph breaks", () => {
    const code = `\`\`\`\n${"a".repeat(3_900)}\n\ninside\n\`\`\``;
    const tail = "b".repeat(500);
    expect(splitAtParagraphs(`${code}\n\n${tail}`, 4_096)).toEqual([code, tail]);
  });
});

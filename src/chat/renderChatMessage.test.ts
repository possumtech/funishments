import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderChatMessageHtml } from "./renderChatMessage.ts";

describe("renderChatMessageHtml", () => {
  test("renders single-line plain text as a paragraph", () => {
    assert.equal(renderChatMessageHtml("ping"), "<p>ping</p>");
    assert.equal(renderChatMessageHtml("Pong: Word."), "<p>Pong: Word.</p>");
  });

  test("renders GitHub-Flavored Markdown tables, task lists, code blocks, and formatting without CSS classes", () => {
    const html = renderChatMessageHtml(
      [
        "**Bold**, *italic*, ~~done~~, and `inline()`.",
        "",
        "- [x] Finish math worksheet",
        "- [ ] Practice piano",
        "",
        "| Factor | Value |",
        "| :--- | ---: |",
        "| 6 × 7 | 42 |",
        "",
        "```ts",
        "const answer = 42;",
        "```",
      ].join("\n"),
    );

    assert.match(html, /<strong>Bold<\/strong>/u);
    assert.match(html, /<em>italic<\/em>/u);
    assert.match(html, /<del>done<\/del>/u);
    assert.match(html, /<code>inline\(\)<\/code>/u);
    assert.match(html, /<input checked="" disabled="" type="checkbox">/u);
    assert.match(html, /<figure>\s*<table>/u);
    assert.match(html, /<th data-align="left">Factor<\/th>/u);
    assert.match(html, /<td data-align="right">42<\/td>/u);
    assert.match(html, /<pre data-lang="ts"><code>const answer = 42;<\/code><\/pre>/u);
    assert.doesNotMatch(html, /\bclass=/iu);
  });

  test("renders inline and display LaTeX to native MathML without CSS classes", () => {
    const html = renderChatMessageHtml(
      "Solve $x^2 + y^2 = z^2$ when:\n\n$$\n\\frac{1}{2} + \\frac{1}{3} = \\frac{5}{6}\n$$",
    );

    assert.match(html, /<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML">/u);
    assert.match(
      html,
      /<div data-chat-math="block"><math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block">/u,
    );
    assert.doesNotMatch(html, /\bclass=/iu);
  });

  test("renders Mermaid code blocks to inline SVG diagrams without external font imports or CSS classes", () => {
    const html = renderChatMessageHtml("```mermaid\nflowchart LR\n  A[Start] --> B[Finish]\n```");

    assert.match(html, /<figure data-chat-diagram><svg\b/u);
    assert.match(html, /Start<\/text>/u);
    assert.match(html, /Finish<\/text>/u);
    assert.doesNotMatch(html, /fonts\.googleapis\.com/u);
    assert.doesNotMatch(html, /\bclass=/iu);
  });

  test("renders safe GFM HTML tags like details, summary, mark, and kbd while escaping dangerous HTML and protocols", () => {
    const html = renderChatMessageHtml(
      [
        "<details>",
        "<summary><strong>Dossier</strong></summary>",
        "<p>Press <kbd>Ctrl</kbd> for <mark>seeds</mark>.</p>",
        "</details>",
        "",
        "<script>alert(1)</script>",
        "",
        "Click [here](javascript:alert(1)) or [safe](https://example.com) and <img src=x onerror=alert(1)>",
      ].join("\n"),
    );

    assert.match(html, /<details>\s*<summary><strong>Dossier<\/strong><\/summary>/u);
    assert.match(html, /<kbd>Ctrl<\/kbd>/u);
    assert.match(html, /<mark>seeds<\/mark>/u);
    assert.doesNotMatch(html, /<script>/iu);
    assert.doesNotMatch(html, /<img\b/iu);
    assert.doesNotMatch(html, /javascript:/iu);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/u);
    assert.match(
      html,
      /<a href="https:\/\/example\.com\/" target="_blank" rel="noopener noreferrer">safe<\/a>/u,
    );
  });

  test("rewrites workspace:/// entry URIs to authenticated /chat/entries targets while rejecting traversal", () => {
    const html = renderChatMessageHtml(
      [
        "![Pie chart](workspace:///charts/pie.svg)",
        "",
        "[Study notes](workspace:///notes/botany.md)",
        "",
        "![Bad](workspace:///../secret.svg)",
      ].join("\n"),
    );

    assert.match(
      html,
      /<img src="\/chat\/entries\?target=workspace%3A%2F%2F%2Fcharts%2Fpie\.svg" alt="Pie chart">/u,
    );
    assert.match(
      html,
      /<a href="\/chat\/entries\?target=workspace%3A%2F%2F%2Fnotes%2Fbotany\.md">Study notes<\/a>/u,
    );
    assert.doesNotMatch(html, /secret\.svg/u);
  });

  test("rewrites skill://<skill>/<subpath> URIs to authenticated /chat/entries targets while rejecting traversal and stripping standalone HTML comments", () => {
    const html = renderChatMessageHtml(
      [
        '![Field diagram](skill://botany/figures/fig1.webp "Field Botany (p. 83)")',
        '<!-- image-meta: {"file":"figures/fig1.webp","page":83} -->',
        "",
        "![Nested plots](skill://geometry/charts/p87-fig1.svg)",
        "",
        "[Chapter 1](skill://botany/chapters/01.md)",
        "",
        "![Traversal](skill://botany/../secret.svg)",
      ].join("\n"),
    );

    assert.match(
      html,
      /<img src="\/chat\/entries\?target=skill%3A%2F%2Fbotany%2Ffigures%2Ffig1\.webp" alt="Field diagram" title="Field Botany \(p\. 83\)">/u,
    );
    assert.match(
      html,
      /<img src="\/chat\/entries\?target=skill%3A%2F%2Fgeometry%2Fcharts%2Fp87-fig1\.svg" alt="Nested plots">/u,
    );
    assert.match(
      html,
      /<a href="\/chat\/entries\?target=skill%3A%2F%2Fbotany%2Fchapters%2F01\.md">Chapter 1<\/a>/u,
    );
    assert.doesNotMatch(html, /secret\.svg/u);
    assert.doesNotMatch(html, /image-meta/iu);
    assert.doesNotMatch(html, /&lt;!--/iu);
  });
});

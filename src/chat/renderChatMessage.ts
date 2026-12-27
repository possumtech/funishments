import { renderMermaidSVG } from "beautiful-mermaid";
import katex from "katex";
import { Marked, type Token, type Tokens } from "marked";
import type { ChatMessage } from "./ChatGateway.ts";

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const ROBLOX_CDN_HOST_SUFFIX = ".rbxcdn.com";
const SAFE_GFM_HTML_TAGS = new Set([
  "b",
  "blockquote",
  "br",
  "code",
  "dd",
  "del",
  "details",
  "dl",
  "dt",
  "em",
  "hr",
  "i",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "strong",
  "sub",
  "summary",
  "sup",
  "u",
  "ul",
  "var",
]);
const VOID_GFM_HTML_TAGS = new Set(["br", "hr"]);

let diagramSequence = 0;

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeGfmHtmlFragment(rawHtml: string): string {
  const withoutComments = rawHtml.replace(/<!--[\s\S]*?-->/gu, "");
  let result = "";
  let lastIndex = 0;
  const tagPattern = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(\s[^>]*)?\s*(\/?)>/gu;
  for (const match of withoutComments.matchAll(tagPattern)) {
    const matchIndex = match.index ?? 0;
    result += escapeHtml(withoutComments.slice(lastIndex, matchIndex));
    lastIndex = matchIndex + match[0].length;

    const closing = match[1] === "/";
    const tag = (match[2] ?? "").toLowerCase();
    const rawAttrs = (match[3] ?? "").trim();
    if (!SAFE_GFM_HTML_TAGS.has(tag)) {
      result += escapeHtml(match[0]);
      continue;
    }
    if (closing) {
      if (rawAttrs || VOID_GFM_HTML_TAGS.has(tag)) {
        result += escapeHtml(match[0]);
      } else {
        result += `</${tag}>`;
      }
      continue;
    }
    if (!rawAttrs) {
      result += `<${tag}>`;
      continue;
    }
    if (tag === "details" && /^open(?:=(?:""|''|"open"|'open'))?$/iu.test(rawAttrs)) {
      result += "<details open>";
      continue;
    }
    result += escapeHtml(match[0]);
  }
  result += escapeHtml(withoutComments.slice(lastIndex));
  if (!result.trim() && rawHtml.includes("<!--")) return "";
  return result;
}

function encodeSubpath(subpath: string): string {
  return subpath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function isSafeWorkspaceEntryPath(entryPath: string): boolean {
  if (
    entryPath.length === 0 ||
    entryPath.length > 240 ||
    entryPath.includes("..") ||
    entryPath.includes("\\") ||
    entryPath.includes("?") ||
    entryPath.includes("#")
  ) {
    return false;
  }
  for (let index = 0; index < entryPath.length; index += 1) {
    const code = entryPath.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function sanitizeHref(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("workspace:///")) {
    const entryPath = trimmed.slice("workspace:///".length);
    if (isSafeWorkspaceEntryPath(entryPath)) {
      return `/chat/entries?target=${encodeURIComponent(`workspace:///${entryPath}`)}`;
    }
    return null;
  }
  const skillUriMatch =
    /^skill:\/\/([a-z0-9][a-z0-9._-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._/-]{0,239}\.(?:png|jpe?g|gif|webp|svg))$/iu.exec(
      trimmed,
    );
  if (skillUriMatch?.[1] && skillUriMatch[2] && !skillUriMatch[2].includes("..")) {
    return `/skills/media/${encodeURIComponent(skillUriMatch[1])}/${encodeSubpath(skillUriMatch[2])}`;
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (SAFE_LINK_PROTOCOLS.has(parsed.protocol)) {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function stripStandaloneHtmlComments(markdownText: string): string {
  return markdownText.replace(/^\s*<!--[\s\S]*?-->\s*$/gmu, "");
}

function isAllowedImageSource(href: string): boolean {
  if (href.startsWith("/") && !href.startsWith("//")) return true;
  try {
    const parsed = new URL(href);
    return parsed.protocol === "https:" && parsed.hostname.endsWith(ROBLOX_CDN_HOST_SUFFIX);
  } catch {
    return false;
  }
}

function renderLatexMath(tex: string, displayMode: boolean): string {
  const source = tex.trim();
  if (!source) return "";
  try {
    const rendered = katex.renderToString(source, {
      output: "mathml",
      displayMode,
      throwOnError: true,
    });
    const mathMatch = rendered.match(/<math[\s\S]*<\/math>/u);
    if (mathMatch) {
      return mathMatch[0].replace(/\sclass="[^"]*"/gu, "");
    }
  } catch {
    // Fall back to escaped source code when LaTeX syntax is invalid.
  }
  return `<code data-math-error>${escapeHtml(source)}</code>`;
}

function sanitizeMermaidSvg(rawSvg: string, diagramId: number): string {
  const prefix = `mermaid-${diagramId}-`;
  return rawSvg
    .replace(/@import\s+url\([^)]*\);\s*/gu, "")
    .replace(/<style>([\s\S]*?)<\/style>/gu, (_full, css: string) => {
      const converted = css.replace(
        /(^|[\s,}])\.([A-Za-z_-][A-Za-z0-9_-]*)/gu,
        '$1[data-svg-role~="$2"]',
      );
      return `<style>${converted}</style>`;
    })
    .replace(/\bclass="([^"]+)"/gu, 'data-svg-role="$1"')
    .replace(/(?<![-\w])id="([^"]+)"/gu, `id="${prefix}$1"`)
    .replace(/url\(#([^)]+)\)/gu, `url(#${prefix}$1)`);
}

function renderMermaidBlock(code: string): string {
  const source = code.trim();
  if (!source) {
    return `<pre data-lang="mermaid"><code></code></pre>\n`;
  }
  try {
    const svg = renderMermaidSVG(source, {
      bg: "var(--otm-card-background-color, #ffffff)",
      fg: "var(--otm-color, #1e293b)",
      line: "var(--otm-muted-color, #64748b)",
      accent: "var(--otm-primary, #2563eb)",
      border: "var(--fun-border, #cbd5e1)",
      transparent: true,
    });
    diagramSequence = (diagramSequence % 100_000) + 1;
    return `<figure data-chat-diagram>${sanitizeMermaidSvg(svg, diagramSequence)}</figure>\n`;
  } catch {
    return `<pre data-lang="mermaid"><code>${escapeHtml(code)}</code></pre>\n`;
  }
}

interface BlockMathToken extends Tokens.Generic {
  type: "blockMath";
  raw: string;
  text: string;
}

interface InlineMathToken extends Tokens.Generic {
  type: "inlineMath";
  raw: string;
  text: string;
  displayMode: boolean;
}

const markdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    {
      name: "blockMath",
      level: "block",
      start(src: string): number | undefined {
        const index = src.search(/\$\$|\\\[/u);
        return index < 0 ? undefined : index;
      },
      tokenizer(src: string): BlockMathToken | undefined {
        const dollarMatch = /^\$\$([\s\S]+?)\$\$(?:\r?\n+|$)/u.exec(src);
        if (dollarMatch?.[1]) {
          return {
            type: "blockMath",
            raw: dollarMatch[0],
            text: dollarMatch[1],
          };
        }
        const bracketMatch = /^\\\[([\s\S]+?)\\\](?:\r?\n+|$)/u.exec(src);
        if (bracketMatch?.[1]) {
          return {
            type: "blockMath",
            raw: bracketMatch[0],
            text: bracketMatch[1],
          };
        }
        return undefined;
      },
      renderer(token: Token): string {
        const mathToken = token as BlockMathToken;
        return `<div data-chat-math="block">${renderLatexMath(mathToken.text, true)}</div>\n`;
      },
    },
    {
      name: "inlineMath",
      level: "inline",
      start(src: string): number | undefined {
        const index = src.search(/\$|\\\(/u);
        return index < 0 ? undefined : index;
      },
      tokenizer(src: string): InlineMathToken | undefined {
        const displayInlineMatch = /^\$\$([^\r\n]+?)\$\$/u.exec(src);
        if (displayInlineMatch?.[1]) {
          return {
            type: "inlineMath",
            raw: displayInlineMatch[0],
            text: displayInlineMatch[1],
            displayMode: true,
          };
        }
        const parenMatch = /^\\\(([^\r\n]+?)\\\)/u.exec(src);
        if (parenMatch?.[1]) {
          return {
            type: "inlineMath",
            raw: parenMatch[0],
            text: parenMatch[1],
            displayMode: false,
          };
        }
        const singleMatch = /^\$(?!\s)((?:\\.|[^$\r\n\\])+?)(?<!\s)\$(?!\d)/u.exec(src);
        if (singleMatch?.[1]) {
          return {
            type: "inlineMath",
            raw: singleMatch[0],
            text: singleMatch[1],
            displayMode: false,
          };
        }
        return undefined;
      },
      renderer(token: Token): string {
        const mathToken = token as InlineMathToken;
        return renderLatexMath(mathToken.text, mathToken.displayMode);
      },
    },
  ],
  renderer: {
    html(token: Tokens.HTML | Tokens.Tag): string {
      const sanitized = sanitizeGfmHtmlFragment(token.text);
      if (!sanitized.trim()) return "";
      if ("block" in token && token.block) {
        const trimmed = sanitized.trim();
        return /^<(?:details|blockquote|p|pre|ul|ol|dl|hr)\b/iu.test(trimmed)
          ? `${trimmed}\n`
          : `<p>${trimmed}</p>\n`;
      }
      return sanitized;
    },
    code({ text, lang }: Tokens.Code): string {
      const language = lang?.trim().split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
      if (language === "mermaid") {
        return renderMermaidBlock(text);
      }
      const langAttr = language ? ` data-lang="${escapeHtml(language)}"` : "";
      return `<pre${langAttr}><code>${escapeHtml(text)}</code></pre>\n`;
    },
    link({ href, title, tokens }: Tokens.Link): string {
      const body = this.parser.parseInline(tokens);
      const safeHref = sanitizeHref(href);
      if (!safeHref) return body;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      if (safeHref.startsWith("/") || safeHref.startsWith("#")) {
        const playAttr = /^\/play(?:\/|\?|$)/u.test(safeHref) ? " data-play-link" : "";
        return `<a href="${escapeHtml(safeHref)}"${titleAttr}${playAttr}>${body}</a>`;
      }
      return `<a href="${escapeHtml(safeHref)}"${titleAttr} target="_blank" rel="noopener noreferrer">${body}</a>`;
    },
    image({ href, title, text }: Tokens.Image): string {
      const safeHref = sanitizeHref(href);
      const alt = escapeHtml(text || "Image");
      if (!safeHref) return alt;
      if (isAllowedImageSource(safeHref)) {
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
        return `<img src="${escapeHtml(safeHref)}" alt="${alt}"${titleAttr}>`;
      }
      return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${alt}</a>`;
    },
    table(token: Tokens.Table): string {
      let header = "";
      for (let i = 0; i < token.header.length; i += 1) {
        const cell = token.header[i];
        if (cell) header += this.tablecell(cell);
      }
      let body = "";
      for (const row of token.rows) {
        let rowHtml = "";
        for (const cell of row) {
          rowHtml += this.tablecell(cell);
        }
        body += this.tablerow({ text: rowHtml });
      }
      const thead = header ? `<thead>\n${this.tablerow({ text: header })}</thead>\n` : "";
      const tbody = body ? `<tbody>\n${body}</tbody>\n` : "";
      return `<figure>\n<table>\n${thead}${tbody}</table>\n</figure>\n`;
    },
    tablerow({ text }: Tokens.TableRow): string {
      return `<tr>\n${text}</tr>\n`;
    },
    tablecell(token: Tokens.TableCell): string {
      const content = this.parser.parseInline(token.tokens);
      const tag = token.header ? "th" : "td";
      const alignAttr = token.align ? ` data-align="${escapeHtml(token.align)}"` : "";
      return `<${tag}${alignAttr}>${content}</${tag}>\n`;
    },
  },
});

export function renderChatMessageHtml(text: string): string {
  const trimmed = stripStandaloneHtmlComments(text).trim();
  if (!trimmed) return "<p></p>";
  const rendered = markdown.parse(trimmed, { async: false });
  return rendered.trim() || "<p></p>";
}

export function createChatMessage(
  id: string,
  sender: "member" | "avatar",
  text: string,
  cursor?: string,
): ChatMessage {
  return {
    id,
    ...(cursor !== undefined ? { cursor } : {}),
    sender,
    text,
    html: renderChatMessageHtml(text),
  };
}

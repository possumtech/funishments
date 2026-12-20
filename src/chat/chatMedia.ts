import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { InputError, NotFoundError } from "../errors.ts";

export const DEFAULT_CHAT_MEDIA_DIR = resolve("agent/media");
const MAXIMUM_MEDIA_BYTES = 5 * 1024 * 1024;
const FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(png|jpe?g|gif|webp|svg)$/iu;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml; charset=utf-8",
  ".webp": "image/webp",
};

export interface ChatMediaDescriptor {
  filename: string;
  filePath: string;
  contentType: string;
}

export interface SavedChatMedia {
  filename: string;
  contentType: string;
  byteLength: number;
  url: string;
  markdown: string;
}

export function resolveChatMediaDescriptor(
  rawFilename: unknown,
  mediaDir: string = DEFAULT_CHAT_MEDIA_DIR,
): ChatMediaDescriptor {
  const filename = typeof rawFilename === "string" ? rawFilename.trim() : "";
  if (!filename || filename.includes("..") || !FILENAME_PATTERN.test(filename)) {
    throw new InputError(
      "Media filename must be a simple name ending in .png, .jpg, .jpeg, .gif, .webp, or .svg.",
    );
  }
  const extension = extname(filename).toLowerCase();
  const contentType = MIME_BY_EXTENSION[extension];
  if (!contentType) {
    throw new InputError("Unsupported chat media extension.");
  }
  return {
    filename,
    filePath: join(mediaDir, filename),
    contentType,
  };
}

function sanitizeSvgContent(rawSvg: string): string {
  const trimmed = rawSvg.trim();
  if (!/<svg[\s>]/iu.test(trimmed)) {
    throw new InputError("SVG content must contain a root <svg> element.");
  }
  return trimmed
    .replace(/<script[\s\S]*?<\/script>/giu, "")
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/giu, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "")
    .replace(/(?:href|xlink:href)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/giu, "");
}

async function fetchRemoteImageBytes(sourceUrl: string): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl.trim());
  } catch {
    throw new InputError("sourceUrl must be a valid HTTP or HTTPS URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new InputError("sourceUrl must use http: or https:.");
  }
  const response = await fetch(parsed, {
    headers: { Accept: "image/*,*/*;q=0.8" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new InputError(`Failed to fetch media from sourceUrl (HTTP ${response.status}).`);
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType && !contentType.startsWith("image/") && !contentType.includes("octet-stream")) {
    throw new InputError(`sourceUrl did not return an image content-type (${contentType}).`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.byteLength === 0 || buffer.byteLength > MAXIMUM_MEDIA_BYTES) {
    throw new InputError("Media file must be between 1 byte and 5 MB.");
  }
  return buffer;
}

export async function saveChatMedia({
  mediaDir = DEFAULT_CHAT_MEDIA_DIR,
  filename: rawFilename,
  alt,
  svg,
  base64,
  sourceUrl,
}: {
  mediaDir?: string;
  filename: string;
  alt?: string;
  svg?: string;
  base64?: string;
  sourceUrl?: string;
}): Promise<SavedChatMedia> {
  const descriptor = resolveChatMediaDescriptor(rawFilename, mediaDir);
  const sourcesProvided = [Boolean(svg), Boolean(base64), Boolean(sourceUrl)].filter(
    Boolean,
  ).length;
  if (sourcesProvided !== 1) {
    throw new InputError("Provide exactly one of svg, base64, or sourceUrl.");
  }

  let bytes: Buffer;
  if (typeof svg === "string") {
    if (!descriptor.filename.toLowerCase().endsWith(".svg")) {
      throw new InputError("The svg field requires a .svg filename.");
    }
    bytes = Buffer.from(sanitizeSvgContent(svg), "utf8");
  } else if (typeof base64 === "string") {
    const cleaned = base64.trim().replace(/^data:[^;]+;base64,/iu, "");
    bytes = Buffer.from(cleaned, "base64");
    if (descriptor.filename.toLowerCase().endsWith(".svg")) {
      bytes = Buffer.from(sanitizeSvgContent(bytes.toString("utf8")), "utf8");
    }
  } else if (typeof sourceUrl === "string") {
    bytes = await fetchRemoteImageBytes(sourceUrl);
    if (descriptor.filename.toLowerCase().endsWith(".svg")) {
      bytes = Buffer.from(sanitizeSvgContent(bytes.toString("utf8")), "utf8");
    }
  } else {
    throw new InputError("No media content provided.");
  }

  if (bytes.byteLength === 0 || bytes.byteLength > MAXIMUM_MEDIA_BYTES) {
    throw new InputError("Media file must be between 1 byte and 5 MB.");
  }

  await mkdir(mediaDir, { recursive: true });
  const tempPath = `${descriptor.filePath}.tmp`;
  await writeFile(tempPath, bytes);
  await rename(tempPath, descriptor.filePath);

  const url = `/chat/media/${encodeURIComponent(descriptor.filename)}`;
  const label = (alt?.trim() || descriptor.filename).replaceAll("]", "\\]");
  return {
    filename: descriptor.filename,
    contentType: descriptor.contentType,
    byteLength: bytes.byteLength,
    url,
    markdown: `![${label}](${url})`,
  };
}

export async function readChatMediaFile(
  rawFilename: unknown,
  mediaDir: string = DEFAULT_CHAT_MEDIA_DIR,
): Promise<{ bytes: Buffer; contentType: string; filename: string }> {
  let descriptor: ChatMediaDescriptor;
  try {
    descriptor = resolveChatMediaDescriptor(rawFilename, mediaDir);
  } catch {
    throw new NotFoundError();
  }
  try {
    const bytes = await readFile(descriptor.filePath);
    return {
      bytes,
      contentType: descriptor.contentType,
      filename: descriptor.filename,
    };
  } catch {
    throw new NotFoundError();
  }
}

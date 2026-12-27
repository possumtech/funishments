import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { NotFoundError } from "../errors.ts";

const MIME_BY_EXTENSION: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml; charset=utf-8",
  ".webp": "image/webp",
};

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;
const SAFE_SKILL_SUBPATH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,239}\.(png|jpe?g|gif|webp|svg)$/iu;

function isContainedWithin(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function readSkillMediaFile(
  rawSkillName: unknown,
  rawSubpath: unknown,
  skillsDir: string | null,
): Promise<{ bytes: Buffer; contentType: string; etag: string; subpath: string }> {
  if (!skillsDir) {
    throw new NotFoundError();
  }
  const skillName = typeof rawSkillName === "string" ? rawSkillName.trim() : "";
  if (!SKILL_NAME_PATTERN.test(skillName)) {
    throw new NotFoundError();
  }

  const subpath = (
    Array.isArray(rawSubpath)
      ? rawSubpath.join("/")
      : typeof rawSubpath === "string"
        ? rawSubpath
        : ""
  )
    .trim()
    .replace(/^\/+/u, "");

  if (
    !subpath ||
    subpath.includes("..") ||
    subpath.includes("\\") ||
    !SAFE_SKILL_SUBPATH.test(subpath)
  ) {
    throw new NotFoundError();
  }

  const extension = extname(subpath).toLowerCase();
  const contentType = MIME_BY_EXTENSION[extension];
  if (!contentType) {
    throw new NotFoundError();
  }

  try {
    const skillRoot = await realpath(join(skillsDir, skillName));
    const candidate = resolve(skillRoot, subpath);
    if (!isContainedWithin(skillRoot, candidate)) {
      throw new NotFoundError();
    }
    const canonicalFile = await realpath(candidate);
    if (!isContainedWithin(skillRoot, canonicalFile)) {
      throw new NotFoundError();
    }
    const info = await stat(canonicalFile);
    if (!info.isFile()) {
      throw new NotFoundError();
    }
    const bytes = await readFile(canonicalFile);
    const etag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
    return {
      bytes,
      contentType,
      etag,
      subpath,
    };
  } catch (error) {
    if (error instanceof NotFoundError) throw error;
    throw new NotFoundError();
  }
}

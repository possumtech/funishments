import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

type Manifest = Record<string, string>;

export type Asset = (sourcePath: string) => string;

export async function loadAssets(): Promise<Asset> {
  const path = resolve("dist/manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8")) as Manifest;
  return (sourcePath) => {
    const output = manifest[sourcePath];
    if (!output) throw new Error(`Asset manifest has no ${sourcePath} entry.`);
    return `/${output}`;
  };
}

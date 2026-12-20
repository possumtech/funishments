import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild, { type Plugin } from "esbuild";

const rootDirectory = resolve(import.meta.dirname, "..");
const publicDirectory = resolve(rootDirectory, "public");
const outputDirectory = resolve(rootDirectory, "dist");

const ENTRY_MAP: Record<string, string> = {
  "src/client.js": "client.js",
  "src/styles.css": "styles.css",
};

const externalRootUrls: Plugin = {
  name: "external-root-urls",
  setup(build) {
    build.onResolve({ filter: /^\// }, (args) =>
      args.kind === "url-token" ? { path: args.path, external: true } : null,
    );
  },
};

async function collectFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const child = resolve(directory, entry.name);
      return entry.isDirectory() ? collectFiles(child) : [child];
    }),
  );
  return nested.flat().sort();
}

async function writeIfChanged(targetPath: string, nextBytes: Uint8Array): Promise<void> {
  const currentBytes = await readFile(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (currentBytes?.equals(nextBytes)) return;
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, nextBytes);
}

export async function buildAssets(): Promise<void> {
  const result = await esbuild.build({
    absWorkingDir: rootDirectory,
    entryPoints: {
      client: "src/client.js",
      styles: "src/styles.css",
    },
    outdir: "dist",
    entryNames: "assets/[name]-[hash]",
    chunkNames: "assets/[name]-[hash]",
    assetNames: "assets/[name]-[hash]",
    bundle: true,
    minify: true,
    splitting: true,
    format: "esm",
    target: "es2024",
    metafile: true,
    write: false,
    plugins: [externalRootUrls],
  });

  const desiredFiles = new Map<string, Uint8Array>();
  for (const file of result.outputFiles) {
    desiredFiles.set(relative(outputDirectory, file.path), file.contents);
  }

  const manifest: Record<string, string> = {};
  const assets: string[] = [];
  for (const [outputPath, meta] of Object.entries(result.metafile.outputs)) {
    const assetPath = relative(outputDirectory, resolve(rootDirectory, outputPath));
    assets.push(`/${assetPath}`);
    const manifestKey = meta.entryPoint ? ENTRY_MAP[meta.entryPoint] : undefined;
    if (manifestKey) manifest[manifestKey] = assetPath;
  }
  for (const key of Object.values(ENTRY_MAP)) {
    if (!manifest[key]) throw new Error(`Build did not emit an output for ${key}.`);
  }
  assets.sort();

  const hash = createHash("sha256");
  for (const asset of assets) {
    const bytes = desiredFiles.get(asset.slice(1));
    if (!bytes) throw new Error(`Build output ${asset} is missing from bundle results.`);
    hash.update(asset);
    hash.update(bytes);
  }

  let workerSource: string | null = null;
  for (const file of await collectFiles(publicDirectory)) {
    const publicPath = relative(publicDirectory, file);
    if (publicPath === "service-worker.js") {
      workerSource = await readFile(file, "utf8");
      continue;
    }
    const bytes = await readFile(file);
    desiredFiles.set(publicPath, bytes);
    hash.update(`/${publicPath}`);
    hash.update(bytes);
  }

  if (workerSource === null) {
    throw new Error("public/service-worker.js was not found.");
  }
  const buildId = hash.digest("hex").slice(0, 16);
  const buildIdToken = 'const BUILD_ID = "development";';
  const buildAssetsToken = "const BUILD_ASSETS = [];";
  if (!workerSource.includes(buildIdToken) || !workerSource.includes(buildAssetsToken)) {
    throw new Error("Service worker build placeholders were not found.");
  }
  const workerOutput = workerSource
    .replace(buildIdToken, `const BUILD_ID = "${buildId}";`)
    .replace(buildAssetsToken, `const BUILD_ASSETS = ${JSON.stringify(assets)};`);

  const deferredFiles = new Map<string, Uint8Array>([
    ["manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8")],
    ["service-worker.js", Buffer.from(workerOutput, "utf8")],
  ]);

  await mkdir(outputDirectory, { recursive: true });
  for (const [relativePath, bytes] of desiredFiles) {
    await writeIfChanged(resolve(outputDirectory, relativePath), bytes);
  }
  for (const [relativePath, bytes] of deferredFiles) {
    desiredFiles.set(relativePath, bytes);
    await writeIfChanged(resolve(outputDirectory, relativePath), bytes);
  }

  for (const existing of await collectFiles(outputDirectory)) {
    const relativePath = relative(outputDirectory, existing);
    if (!desiredFiles.has(relativePath)) {
      await rm(existing, { force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildAssets();
}

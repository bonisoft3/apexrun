#!/usr/bin/env -S deno run -A
// Mechanically prepares native inputs before compiling desktop/mobile hosts:
//   1. Resolves Omnishell (monorepo sibling or pinned `mise where github:bonisoft3/omnishell`).
//   2. Seeds and sha256-verifies all 314 art-pack assets into `.seed-assets/`.
//   3. Runs `projectAppNative` to emit `desktop/fixtures/arena_{winio,divkit}.json`.
//   4. Bundles `desktop/fixtures/apexrun_sim_bundle.js` and `desktop/fixtures/coconut_beach.glb`.

import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..");
const repoRoot = path.resolve(appDir, "../..");

async function exists(p: string): Promise<boolean> {
  return Deno.stat(p).then(() => true, () => false);
}

async function resolveOmnishellDir(): Promise<string> {
  const fromEnv = Deno.env.get("OMNISHELL_DIR")?.trim();
  if (fromEnv && (await exists(path.join(fromEnv, "project-native.ts")))) {
    return path.resolve(fromEnv);
  }
  const monorepoOmnishell = path.join(repoRoot, "plugins/omnishell");
  if (await exists(path.join(monorepoOmnishell, "project-native.ts"))) {
    return monorepoOmnishell;
  }
  const res = await new Deno.Command("mise", {
    args: ["where", "github:bonisoft3/omnishell"],
    cwd: appDir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (res.success) {
    const dir = new TextDecoder().decode(res.stdout).trim();
    if (dir && (await exists(path.join(dir, "project-native.ts")))) {
      return dir;
    }
  }
  throw new Error("Could not locate omnishell directory (set OMNISHELL_DIR or install via mise)");
}

const omnishellDir = await resolveOmnishellDir();
const seedDir = path.join(appDir, ".seed-assets");
await Deno.mkdir(seedDir, { recursive: true });

const { seed } = await import(pathToFileURL(path.join(appDir, "services/assets/seed.ts")).href);
const manifest = JSON.parse(await Deno.readTextFile(path.join(appDir, "assets/manifest.json")));
await seed(manifest, "https://storage.googleapis.com/trash-362115-supertuxkart-assets", {
  has: (f: string) => exists(path.join(seedDir, f)),
  put: (f: string, b: Uint8Array) => Deno.writeFile(path.join(seedDir, f), b),
});
await Deno.copyFile(path.join(appDir, "assets/manifest.json"), path.join(seedDir, "manifest.json"));

const { projectAppNative } = await import(
  pathToFileURL(path.join(omnishellDir, "project-native.ts")).href
) as {
  projectAppNative: (appUrl: URL) => Promise<{
    screens: Record<string, { winio: unknown; divkit: unknown }>;
  }>;
};

const projection = await projectAppNative(pathToFileURL(appDir + "/"));
const arena = projection.screens.arena;
if (!arena) {
  throw new Error("projectAppNative did not emit an 'arena' screen");
}
const fixturesDir = path.join(appDir, "desktop/fixtures");
await Deno.mkdir(fixturesDir, { recursive: true });
await Deno.copyFile(path.join(appDir, "assets/manifest.json"), path.join(fixturesDir, "art_manifest.json"));
await Deno.writeTextFile(path.join(fixturesDir, "arena_winio.json"), JSON.stringify(arena.winio, null, 2) + "\n");
await Deno.writeTextFile(path.join(fixturesDir, "arena_divkit.json"), JSON.stringify(arena.divkit, null, 2) + "\n");

const omnishellUrl = pathToFileURL(omnishellDir + path.sep).href;
const appRootOmnishell = new URL("/omnishell/", pathToFileURL(appDir + path.sep)).href;
const tempDenoConfig = await Deno.makeTempFile({ prefix: "apexrun-bundle-", suffix: ".json" });
try {
  await Deno.writeTextFile(
    tempDenoConfig,
    JSON.stringify({
      imports: {
        "/omnishell/": omnishellUrl,
        [appRootOmnishell]: omnishellUrl,
      },
    }),
  );

  const bundleOut = await new Deno.Command("deno", {
    args: [
      "bundle",
      "--format",
      "iife",
      "--no-lock",
      "-c",
      tempDenoConfig,
      path.join(appDir, "shell/engine/native_runtime_entry.js"),
      "-o",
      path.join(fixturesDir, "apexrun_sim_bundle.js"),
    ],
    cwd: appDir,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!bundleOut.success) {
    throw new Error("deno bundle apexrun_sim_bundle.js failed");
  }

  const glbOut = await new Deno.Command("deno", {
    args: [
      "eval",
      "--no-lock",
      "-c",
      tempDenoConfig,
      `import { buildStageGltf } from ${JSON.stringify(pathToFileURL(path.join(appDir, "shell/engine/stage_gltf.js")).href)};
       const { glb } = buildStageGltf("coconut-beach", { textureSize: 8 });
       await Deno.writeFile(${JSON.stringify(path.join(fixturesDir, "coconut_beach.glb"))}, glb);`,
    ],
    cwd: appDir,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!glbOut.success) {
    throw new Error("coconut_beach.glb refresh failed");
  }
} finally {
  await Deno.remove(tempDenoConfig).catch(() => {});
}

console.log(`Prepared native assets, Winio/DivKit projections, bundle, and fixture glb (omnishell=${omnishellDir})`);

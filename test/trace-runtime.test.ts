import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "pathe";
import { traceNodeModules } from "../src/index.ts";
import type { TracedFile } from "../src/types.ts";

// https://github.com/nitrojs/nitro/pull/5294
//
// When Node.js itself is installed as a package (pnpm runtime /
// `devEngines.runtime`), `process.execPath` lives inside `node_modules`, e.g.
// `node_modules/.pnpm/node@runtime+…/node_modules/node/bin/node`. A traced
// package that references that path makes nft emit the build's own Node.js
// binary as an asset, which must never be copied into the output.

const originalExecPath = Object.getOwnPropertyDescriptor(process, "execPath")!;

function setExecPath(value: string) {
  Object.defineProperty(process, "execPath", { ...originalExecPath, value });
}

afterEach(() => {
  Object.defineProperty(process, "execPath", originalExecPath);
});

async function write(file: string, content: string) {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
}

/**
 * Create an app with a `runtime-ref` dependency that reads the Node.js binary
 * (through the symlinked top-level path under pnpm). The entry imports it
 * unless `importRef` is false (then it is only reached via `traceInclude`).
 */
async function createApp(layout: "flat" | "pnpm", importRef: boolean) {
  // Realpath the temp dir (e.g. `/tmp` -> `/private/tmp` on macOS) so the paths
  // below are the canonical ones nft reports.
  const rootDir = await realpath(await mkdtemp(join(tmpdir(), "nf3-runtime-")));
  const nodeModules = join(rootDir, "node_modules");

  // Where the package manager installed the runtime package.
  const nodePkgDir =
    layout === "pnpm"
      ? join(nodeModules, ".pnpm/node@runtime+24.0.0/node_modules/node")
      : join(nodeModules, "node");
  await write(
    join(nodePkgDir, "package.json"),
    JSON.stringify({ name: "node", version: "24.0.0", bin: { node: "bin/node" } }),
  );
  await write(join(nodePkgDir, "bin/node"), "#!/bin/sh\n# fake node binary\n");
  if (layout === "pnpm") {
    await symlink(".pnpm/node@runtime+24.0.0/node_modules/node", join(nodeModules, "node"), "dir");
  }

  // The package references the binary through the top-level path, which under
  // pnpm is a symlink while `process.execPath` is the real path.
  const refPath = join(nodeModules, "node/bin/node");
  await write(
    join(nodeModules, "runtime-ref/package.json"),
    JSON.stringify({ name: "runtime-ref", version: "1.0.0", main: "index.js" }),
  );
  await write(
    join(nodeModules, "runtime-ref/index.js"),
    `const fs = require("fs");\nmodule.exports = fs.readFileSync(${JSON.stringify(refPath)});\n`,
  );
  await write(join(rootDir, "index.mjs"), importRef ? `import "runtime-ref";\n` : `export {};\n`);

  return { rootDir, input: join(rootDir, "index.mjs"), execPath: join(nodePkgDir, "bin/node") };
}

describe("running Node.js executable", () => {
  const tempDirs: string[] = [];
  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // `traceInclude` covers the follow-up transitive trace of force-included
  // packages, which runs nft a second time.
  it.each([
    ["flat", "import"],
    ["pnpm", "import"],
    ["flat", "traceInclude"],
    ["pnpm", "traceInclude"],
  ] as const)("is never traced (%s layout, %s)", async (layout, via) => {
    const { rootDir, input, execPath } = await createApp(layout, via === "import");
    tempDirs.push(rootDir);
    setExecPath(execPath);

    let tracedFiles: Record<string, TracedFile> = {};
    let traceResultFiles: string[] = [];
    const outDir = join(rootDir, ".output");
    await traceNodeModules([input], {
      rootDir,
      outDir,
      traceInclude: via === "traceInclude" ? ["runtime-ref"] : [],
      hooks: {
        traceResult: (result) => {
          traceResultFiles = [...result.fileList].map((f) => normalize(f));
        },
        tracedFiles: (files) => {
          tracedFiles = files;
        },
      },
    });

    // Sanity check: nft does emit the binary, so the test exercises the guard.
    if (via === "import") {
      expect(traceResultFiles.some((f) => f.endsWith("node/bin/node"))).toBe(true);
    }

    const traced = Object.keys(tracedFiles);
    expect(traced).toContain(join(rootDir, "node_modules/runtime-ref/index.js"));
    expect(traced.filter((f) => f.endsWith("node/bin/node"))).toEqual([]);

    expect(existsSync(join(outDir, "node_modules/runtime-ref/index.js"))).toBe(true);
    expect(existsSync(join(outDir, "node_modules/node/bin/node"))).toBe(false);
  });
});

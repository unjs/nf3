import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, normalize } from "pathe";

const probeCalls = vi.hoisted(
  () => [] as Array<{ path: string; bytesRead: number; readRest: boolean }>,
);

vi.mock("node:fs/promises", async (importOriginal) => {
  const fsp = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fsp,
    open: async (filePath: Parameters<typeof fsp.open>[0], ...rest: any[]) => {
      const fh = await (fsp.open as any)(filePath, ...rest);
      const record = { path: normalize(String(filePath)), bytesRead: 0, readRest: false };
      probeCalls.push(record);
      const origRead = fh.read.bind(fh);
      const origReadFile = fh.readFile.bind(fh);
      fh.read = async (...args: any[]) => {
        const res = await origRead(...args);
        record.bytesRead += res.bytesRead;
        return res;
      };
      fh.readFile = async (...args: any[]) => {
        record.readRest = true;
        return origReadFile(...args);
      };
      return fh;
    },
  };
});

const { traceNodeModules } = await import("../src/index.ts");
const { CachedFileSystem } = createRequire(import.meta.url)("@vercel/nft/out/fs.js") as {
  CachedFileSystem: { prototype: { _internalReadFile: (p: string) => Promise<string | null> } };
};

async function write(file: string, content: string | Buffer) {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
}

async function writePkg(rootDir: string, name: string, files: Record<string, string | Buffer>) {
  const dir = join(rootDir, "node_modules", name);
  await write(
    join(dir, "package.json"),
    JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
  );
  for (const [subpath, content] of Object.entries(files)) {
    await write(join(dir, subpath), content);
  }
}

function makeElfPayload(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x41);
  buf.set([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01], 0);
  buf.fill(0x00, 7, 16);
  return buf;
}

describe("skipping binary reads during trace", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    probeCalls.length = 0;
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function trace(rootDir: string, entry: string) {
    const warnings: Error[] = [];
    const outDir = join(rootDir, ".output");
    await traceNodeModules([entry], {
      rootDir,
      outDir,
      hooks: {
        traceResult: (result) => {
          warnings.push(...result.warnings);
        },
      },
    });
    return { outDir, warnings };
  }

  it("never reads process.execPath or /proc/self/exe", async () => {
    const rootDir = await realpath(await mkdtemp(join(tmpdir(), "nf3-bin-exec-")));
    tempDirs.push(rootDir);

    const refPaths =
      process.platform === "linux" ? [process.execPath, "/proc/self/exe"] : [process.execPath];
    await writePkg(rootDir, "detect-like", {
      "index.js": [
        `const fs = require("fs");`,
        ...refPaths.map((p, i) => `const P${i} = ${JSON.stringify(p)};`),
        `module.exports = () => [${refPaths.map((_, i) => `fs.readFileSync(P${i})`).join(", ")}];`,
      ].join("\n"),
    });
    const entry = join(rootDir, "index.mjs");
    await write(entry, `import "detect-like";\n`);

    const realExecPath = normalize(await realpath(process.execPath));
    const forbidden = new Set([...refPaths, realExecPath].map((p) => normalize(p)));
    const fullReads = vi.spyOn(CachedFileSystem.prototype, "_internalReadFile");

    const { outDir, warnings } = await trace(rootDir, entry);

    expect(fullReads.mock.calls.filter(([p]) => forbidden.has(normalize(String(p))))).toEqual([]);
    expect(probeCalls.filter((c) => forbidden.has(c.path))).toEqual([]);
    expect(warnings).toEqual([]);
    expect(existsSync(join(outDir, "node_modules/detect-like/index.js"))).toBe(true);
  });

  it("skips full reads of binary assets while copying them", async () => {
    const rootDir = await realpath(await mkdtemp(join(tmpdir(), "nf3-bin-assets-")));
    tempDirs.push(rootDir);

    const elfPayload = makeElfPayload(64 * 1024);
    const wasmPayload = Buffer.concat([
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      Buffer.alloc(16 * 1024, 0x01),
    ]);
    const soPayload = makeElfPayload(16 * 1024);

    await writePkg(rootDir, "bin-pkg", {
      "bin/tool": elfPayload,
      "mod.wasm": wasmPayload,
      "libvips.so.8.17.3": soPayload,
      empty: "",
      "index.js": [
        `const fs = require("fs");`,
        `const path = require("path");`,
        `exports.tool = fs.readFileSync(path.join(__dirname, "bin/tool"));`,
        `exports.wasm = require("./mod.wasm");`,
        `exports.so = fs.readFileSync(path.join(__dirname, "libvips"));`,
        `exports.empty = fs.readFileSync(path.join(__dirname, "empty"));`,
      ].join("\n"),
    });
    await symlink("libvips.so.8.17.3", join(rootDir, "node_modules/bin-pkg/libvips"));
    const entry = join(rootDir, "index.mjs");
    await write(entry, `import "bin-pkg";\n`);

    const fullReads = vi.spyOn(CachedFileSystem.prototype, "_internalReadFile");
    const { outDir, warnings } = await trace(rootDir, entry);

    const readPaths = fullReads.mock.calls.map(([p]) => normalize(String(p)));
    for (const suffix of ["/bin/tool", "/mod.wasm", "/libvips.so.8.17.3"]) {
      expect(readPaths.some((p) => p.endsWith(suffix))).toBe(false);
      const probe = probeCalls.find((c) => c.path.endsWith(suffix));
      expect(probe?.bytesRead).toBeLessThanOrEqual(4096);
      expect(probe?.readRest).toBe(false);
    }
    expect(probeCalls.some((c) => c.path.endsWith("/empty"))).toBe(false);
    expect(warnings).toEqual([]);

    const copiedTool = join(outDir, "node_modules/bin-pkg/bin/tool");
    expect((await readFile(copiedTool)).equals(elfPayload)).toBe(true);
    expect(existsSync(join(outDir, "node_modules/bin-pkg/mod.wasm"))).toBe(true);
    expect(existsSync(join(outDir, "node_modules/bin-pkg/libvips.so.8.17.3"))).toBe(true);
  });

  it("traces dependencies of extensionless JS scripts, polyglots, and nonstandard extensions", async () => {
    const rootDir = await realpath(await mkdtemp(join(tmpdir(), "nf3-bin-cli-")));
    tempDirs.push(rootDir);

    await writePkg(rootDir, "small-dep", { "index.js": `module.exports = "small";\n` });
    await writePkg(rootDir, "large-dep", { "index.js": `module.exports = "large";\n` });
    await writePkg(rootDir, "poly-dep", { "index.js": `module.exports = "poly";\n` });
    await writePkg(rootDir, "nul-dep", { "index.js": `module.exports = "nul";\n` });
    await writePkg(rootDir, "bin-dep", { "index.js": `module.exports = "bin";\n` });

    const prefix = "#!/usr/bin/env node\n// ";
    const mid = "\nconst ";
    const padLen = 4095 - Buffer.byteLength(prefix) - Buffer.byteLength(mid);
    const largeCli = `${prefix}${"a".repeat(padLen)}${mid}あ = require("large-dep");\nmodule.exports = あ;\n`;

    await writePkg(rootDir, "cli-pkg", {
      "bin/small-cli": `#!/usr/bin/env node\nmodule.exports = require("small-dep");\n`,
      "bin/large-cli": largeCli,
      "bin/poly-cli": [
        "#!/bin/sh",
        `// 2>/dev/null; exec node "$0" "$@"`,
        `module.exports = require("poly-dep");`,
        "",
      ].join("\n"),
      "bin/nul-cli": `#!/usr/bin/env node\n// \0\nmodule.exports = require("nul-dep");\n`,
      "worker.bin": `module.exports = require("bin-dep");\n`,
      "index.js": [
        `const fs = require("fs");`,
        `const path = require("path");`,
        `exports.a = fs.readFileSync(path.join(__dirname, "bin/small-cli"));`,
        `exports.b = fs.readFileSync(path.join(__dirname, "bin/large-cli"));`,
        `exports.c = require("./bin/poly-cli");`,
        `exports.d = require("./worker.bin");`,
        `exports.e = require("./bin/nul-cli");`,
      ].join("\n"),
    });
    const entry = join(rootDir, "index.mjs");
    await write(entry, `import "cli-pkg";\n`);

    const { outDir, warnings } = await trace(rootDir, entry);

    expect(warnings).toEqual([]);
    expect(existsSync(join(outDir, "node_modules/small-dep/index.js"))).toBe(true);
    expect(existsSync(join(outDir, "node_modules/large-dep/index.js"))).toBe(true);
    expect(existsSync(join(outDir, "node_modules/poly-dep/index.js"))).toBe(true);
    expect(existsSync(join(outDir, "node_modules/bin-dep/index.js"))).toBe(true);
    expect(existsSync(join(outDir, "node_modules/nul-dep/index.js"))).toBe(true);
  });
});

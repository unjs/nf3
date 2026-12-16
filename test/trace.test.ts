import { describe, expect, it, vi } from "vitest";
import { traceNodeModules } from "../src/index.ts";
import { fileURLToPath } from "node:url";
import { cp, lstat, readlink, realpath, rm, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { normalize } from "pathe";
import type { TraceHooks } from "../src/types.ts";

describe("traceNodeModules", () => {
  it("traceNodeModules", async () => {
    const input = fileURLToPath(new URL("fixture/index.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/trace", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await cp(input, `${outDir}/index.mjs`);

    const hooks: TraceHooks = {
      traceStart: vi.fn(),
      traceResult: vi.fn(),
      tracedFiles: vi.fn(),
      tracedPackages: vi.fn(),
    };

    const layout = await traceNodeModules([input], { outDir, hooks });

    const entry = await import(`${outDir}/index.mjs`);

    expect(entry.default).toMatchObject({
      depA: "@fixture/nitro-lib@1.0.0+@fixture/nested-lib@1.0.0",
      depB: "@fixture/nitro-lib@2.0.1+@fixture/nested-lib@2.0.1",
      depLib: "@fixture/nitro-lib@2.0.0+@fixture/nested-lib@2.0.0",
      extraUtils: "@fixture/nitro-utils/extra",
      subpathLib: "@fixture/nitro-lib@2.0.0",
    });

    expect(hooks.traceStart).toHaveBeenCalledOnce();
    expect(hooks.traceResult).toHaveBeenCalledOnce();
    expect(hooks.tracedFiles).toHaveBeenCalledOnce();
    expect(hooks.tracedPackages).toHaveBeenCalledOnce();

    // Versions with external parents: the root-level one is hoisted, the others
    // are linked under their parents' `node_modules`.
    expect(layout.packages["@fixture/nitro-lib"]).toMatchObject({
      hoisted: "2.0.0",
      versions: {
        "1.0.0": { outPath: "node_modules/.nf3/@fixture/nitro-lib@1.0.0", hoisted: false },
        "2.0.0": { outPath: "node_modules/.nf3/@fixture/nitro-lib@2.0.0", hoisted: true },
        "2.0.1": { outPath: "node_modules/.nf3/@fixture/nitro-lib@2.0.1", hoisted: false },
      },
    });
    expect(layout.packages["@fixture/nitro-dep-a"]).toMatchObject({
      hoisted: "1.0.0",
      versions: { "1.0.0": { outPath: "node_modules/@fixture/nitro-dep-a", hoisted: true } },
    });
    const linkedPath = path.join(
      outDir,
      "node_modules/@fixture/nitro-dep-a/node_modules/@fixture/nitro-lib",
    );
    const linked = await lstat(linkedPath);
    if (linked.isSymbolicLink()) {
      // A junction stores the absolute target of the build machine, so prebuilt
      // output moved elsewhere cannot resolve it (#87). A relative directory
      // symlink is portable.
      expect(path.isAbsolute(await readlink(linkedPath))).toBe(false);
    } else {
      // Windows without symlink privileges: `linkPackage` copies the package.
      expect((await stat(linkedPath)).isDirectory()).toBe(true);
    }
  });

  // https://github.com/nitrojs/nitro/issues/4731
  // Two versions of a package passed only as direct inputs (imported by bundled
  // code), so neither has traced parents. The version Node.js resolves from
  // `rootDir` must be hoisted — regardless of input order — and the returned
  // layout must tell the caller where the other one went.
  it.each([
    ["root first", false],
    ["root last", true],
  ])("hoists the rootDir-resolvable version (%s)", async (_, reverse) => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const outDir = fileURLToPath(new URL(`dist/hoist-root-${reverse}`, import.meta.url));
    const rootInput = path.join(rootDir, "node_modules/@fixture/hoist-dep/index.mjs");
    const nestedInput = path.join(
      rootDir,
      "packages/composition/node_modules/@fixture/hoist-dep/index.mjs",
    );
    const input = reverse ? [nestedInput, rootInput] : [rootInput, nestedInput];

    await rm(outDir, { recursive: true, force: true });

    const tracedLayout = vi.fn();
    const layout = await traceNodeModules(input, {
      rootDir,
      outDir,
      writePackageJson: true,
      hooks: { tracedLayout },
    });

    expect(tracedLayout).toHaveBeenCalledExactlyOnceWith(layout);
    expect(layout.packages["@fixture/hoist-dep"]).toEqual({
      name: "@fixture/hoist-dep",
      hoisted: "1.0.0",
      versions: {
        "1.0.0": {
          path: normalize(await realpath(path.dirname(rootInput))),
          outPath: "node_modules/.nf3/@fixture/hoist-dep@1.0.0",
          hoisted: true,
        },
        "2.0.0": {
          path: normalize(await realpath(path.dirname(nestedInput))),
          outPath: "node_modules/.nf3/@fixture/hoist-dep@2.0.0",
          hoisted: false,
        },
      },
    });
    expect(layout.files).toEqual({
      [rootInput]: "node_modules/.nf3/@fixture/hoist-dep@1.0.0/index.mjs",
      [nestedInput]: "node_modules/.nf3/@fixture/hoist-dep@2.0.0/index.mjs",
    });

    // The bare specifier resolves to the hoisted version...
    const hoisted = await import(path.join(outDir, "node_modules/@fixture/hoist-dep/index.mjs"));
    expect(hoisted.default).toBe("@fixture/hoist-dep@1.0.0");
    // ...and every reported output path exists with the expected version.
    for (const [file, outPath] of Object.entries(layout.files)) {
      const mod = await import(path.join(outDir, outPath));
      expect(mod.default).toBe(file === rootInput ? hoisted.default : "@fixture/hoist-dep@2.0.0");
    }

    const pkgJSON = JSON.parse(await readFile(path.join(outDir, "package.json"), "utf8"));
    expect(pkgJSON.dependencies).toEqual({ "@fixture/hoist-dep": "1.0.0" });
  });

  // Reusing an outDir must not leave a stale top-level link that disagrees with
  // the reported layout, and relative inputs resolve against cwd (like nft).
  it("relinks the hoisted version over a stale link", async () => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/hoist-relink", import.meta.url));
    const rootInput = path.join(rootDir, "node_modules/@fixture/hoist-dep/index.mjs");
    const nestedDir = path.join(rootDir, "packages/composition");
    const nestedInput = path.join(nestedDir, "node_modules/@fixture/hoist-dep/index.mjs");
    const input = [path.relative(process.cwd(), rootInput), nestedInput];

    await rm(outDir, { recursive: true, force: true });

    // From the workspace package, the nested version is the resolvable one
    const first = await traceNodeModules(input, { rootDir: nestedDir, outDir });
    expect(first.packages["@fixture/hoist-dep"]!.hoisted).toBe("2.0.0");

    const layout = await traceNodeModules(input, { rootDir, outDir });
    expect(layout.packages["@fixture/hoist-dep"]!.hoisted).toBe("1.0.0");
    expect(layout.files[input[0]!]).toBe("node_modules/.nf3/@fixture/hoist-dep@1.0.0/index.mjs");
    expect(
      JSON.parse(
        await readFile(path.join(outDir, "node_modules/@fixture/hoist-dep/package.json"), "utf8"),
      ).version,
    ).toBe("1.0.0");
  });

  it("traces package imports with wildcard trailers and external targets", async () => {
    const input = fileURLToPath(new URL("fixture/package-imports.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/package-imports", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/package-imports.mjs`);

    await traceNodeModules([input], { outDir });

    await expect(
      stat(
        path.join(
          outDir,
          "node_modules",
          "@fixture",
          "imports-wildcard",
          "runtime",
          "internal",
          "marker.js",
        ),
      ),
    ).resolves.toBeTruthy();
    // `"#utils/*": "@fixture/nitro-utils/*"` — a wildcard import resolving to
    // another package, so the dependency has to be traced and copied too.
    await expect(
      stat(path.join(outDir, "node_modules", "@fixture", "nitro-utils", "extra.mjs")),
    ).resolves.toBeTruthy();
    await expect(import(`${outDir}/package-imports.mjs`)).resolves.toMatchObject({
      default: "package-imports-wildcard",
      extraUtils: "@fixture/nitro-utils/extra",
    });
  });

  it("keeps a folder under a package's own node_modules without package.json in that package", async () => {
    const input = fileURLToPath(new URL("fixture/vendored.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/vendored", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/vendored.mjs`);

    const layout = await traceNodeModules([input], { outDir });

    await expect(import(`${outDir}/vendored.mjs`)).resolves.toMatchObject({
      default: "@fixture/vendored-lib+helper+single",
    });
    expect(layout.packages.helper).toBeUndefined();
    await expect(stat(path.join(outDir, "node_modules", "helper"))).rejects.toThrow();
  });

  it("links a vendored folder's own dependency inside that folder", async () => {
    const input = fileURLToPath(new URL("fixture/vendored-mv.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/vendored-mv", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/vendored-mv.mjs`);

    await traceNodeModules([input], { outDir });

    await expect(import(`${outDir}/vendored-mv.mjs`)).resolves.toMatchObject({
      default: {
        own: "@fixture/vendored-dep@2.0.0",
        helper: "@fixture/vendored-dep@1.0.0",
        helper2: "@fixture/vendored-dep@1.0.0",
      },
    });
  });

  it("links vendored dependencies of each install of the same package version", async () => {
    const input = fileURLToPath(new URL("fixture/vendored-mv-dup.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/vendored-mv-dup", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/vendored-mv-dup.mjs`);

    await traceNodeModules([input], { outDir });

    const expected = {
      own: "@fixture/vendored-dep@2.0.0",
      helper: "@fixture/vendored-dep@1.0.0",
      helper2: "@fixture/vendored-dep@1.0.0",
    };
    await expect(import(`${outDir}/vendored-mv-dup.mjs`)).resolves.toMatchObject({
      default: { top: expected, nested: expected },
    });
  });

  it("keeps a folder without package.json at an install position reachable by its siblings", async () => {
    const input = fileURLToPath(new URL("fixture/sibling.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/sibling", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/sibling.mjs`);

    await traceNodeModules([input], { outDir });

    await expect(import(`${outDir}/sibling.mjs`)).resolves.toMatchObject({
      default: "consumer+sibling-helper",
    });
  });

  it("traceNodeModules with fullTraceInclude", async () => {
    const input = fileURLToPath(new URL("fixture/index.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/trace", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/index.mjs`);
    await traceNodeModules([input], { outDir, fullTraceInclude: ["@fixture/nitro-utils"] });

    expect(
      await readFile(path.join(outDir, "node_modules", "@fixture", "nitro-utils", "README.md"), {
        encoding: "utf8",
      }),
    ).toMatch("# Title");
  });

  // Regression for https://github.com/nodejs/orchestrion-js/issues/80
  // A package force-included via `traceInclude` (e.g. orchestrion, loaded at
  // runtime through `node --import` rather than statically imported) is copied
  // whole, but its runtime dependencies must be followed transitively too —
  // otherwise the output crashes at runtime with a missing module (e.g. the
  // `meriyah` parser that orchestrion requires).
  it("traces transitive dependencies of a traceInclude package", async () => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const input = fileURLToPath(new URL("fixture/force-include.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/force-include", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/force-include.mjs`);

    await traceNodeModules([input], {
      rootDir,
      outDir,
      traceInclude: ["@fixture/force-included"],
    });

    const scope = path.join(outDir, "node_modules", "@fixture");
    // The force-included package itself is copied...
    await expect(stat(path.join(scope, "force-included", "index.mjs"))).resolves.toBeTruthy();
    // ...along with its direct runtime dependency...
    await expect(stat(path.join(scope, "transitive-a", "index.mjs"))).resolves.toBeTruthy();
    // ...and the transitive-of-transitive dependency.
    await expect(stat(path.join(scope, "transitive-b", "index.mjs"))).resolves.toBeTruthy();
  });

  // Regression for the multi-version dedup of a traceInclude package's own
  // runtime dependency. `@fixture/force-included-mv` (force-traced) needs
  // `@fixture/mv-dep@1.0.0`, while the app statically imports `@fixture/mv-dep@2.0.0`.
  // The force-included package's files must be attributed as the parent of its
  // transitive dep so dedup links v1.0.0 under it — otherwise it resolves the
  // hoisted v2.0.0 at runtime.
  it("dedups a traceInclude package's own multi-version dependency", async () => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const input = fileURLToPath(new URL("fixture/force-include-mv.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/force-include-mv", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/force-include-mv.mjs`);

    await traceNodeModules([input], {
      rootDir,
      outDir,
      traceInclude: ["@fixture/force-included-mv"],
    });

    // The app entry resolves the hoisted (newer) version at the top level.
    const app = await import(`${outDir}/force-include-mv.mjs`);
    expect(app.default).toBe("@fixture/mv-dep@2.0.0");

    // The force-included package must still resolve its own (older) version,
    // linked under its `node_modules` rather than falling back to the hoisted one.
    const forceIncluded = await import(
      path.join(outDir, "node_modules", "@fixture", "force-included-mv", "index.mjs")
    );
    expect(forceIncluded.default).toBe("@fixture/force-included-mv@1.0.0+@fixture/mv-dep@1.0.0");
  });

  // The transitive trace of a traceInclude package must follow only its declared
  // runtime entry points, not every shipped `.js`. `@fixture/force-included-dev`
  // ships a `build.config.mjs` importing a devDependency that its runtime entry
  // never touches; that devDependency must stay out of the output.
  it("does not follow dev-only files when tracing a traceInclude package", async () => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const input = fileURLToPath(new URL("fixture/force-include-dev.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/force-include-dev", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/force-include-dev.mjs`);

    await traceNodeModules([input], {
      rootDir,
      outDir,
      traceInclude: ["@fixture/force-included-dev"],
    });

    const scope = path.join(outDir, "node_modules", "@fixture");
    // The runtime dependency (reachable from the entry) is traced and copied...
    await expect(stat(path.join(scope, "runtime-dep", "index.mjs"))).resolves.toBeTruthy();
    // ...but the devDependency, only reachable from `build.config.mjs`, is not.
    await expect(stat(path.join(scope, "dev-dep"))).rejects.toThrow();
  });

  // Regression for https://github.com/unjs/nf3/issues/57
  // A package force-included via `traceInclude` whose `exports` map is keyed only
  // by `import`/`require` (no top-level `default` or `./package.json` export) must
  // still resolve when the caller passes minimal `conditions` (e.g. Nitro's
  // `["node"]`). Previously it was silently dropped because resolution used the
  // raw caller conditions, which match none of the package's export keys.
  it("traces a traceInclude package with import/require-only exports under minimal conditions", async () => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const input = fileURLToPath(new URL("fixture/force-include-conditions.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/force-include-conditions", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/force-include-conditions.mjs`);

    await traceNodeModules([input], {
      rootDir,
      outDir,
      conditions: ["node"],
      traceInclude: ["@fixture/conditional-exports"],
    });

    const scope = path.join(outDir, "node_modules", "@fixture");
    // The force-included package (import/require-only exports) is copied...
    await expect(stat(path.join(scope, "conditional-exports", "index.mjs"))).resolves.toBeTruthy();
    // ...along with its transitively-traced runtime dependency.
    await expect(stat(path.join(scope, "conditional-dep", "index.mjs"))).resolves.toBeTruthy();
  });

  // Regression for https://github.com/unjs/nf3/issues/60
  // A `traceInclude` entry carrying a subpath (e.g. `@fixture/subpath-native/sub`
  // — the exact specifier that failed to resolve) must trace the whole package.
  // Here `@fixture/subpath-native` is declared only by `@fixture/subpath-framework`
  // (bundled, passed via `traceIncludeRoots`) and nested under it rather than
  // hoisted to the app root — mirroring pnpm's non-hoisted layout. Previously the
  // subpath entry was compared against bare dependency names, never matched the
  // declarer, and — unresolvable from `rootDir` — was silently dropped, leaving the
  // package out of the output. It must now normalize to its package name and match.
  // The package also ships a restrictive `exports` map (only `./sub`, no `.` nor
  // `./package.json`) like real native deps, so it is located via the disk walk.
  it("traces a traceInclude entry that carries a subpath", async () => {
    const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
    const input = fileURLToPath(new URL("fixture/subpath.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/subpath", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/subpath.mjs`);

    await traceNodeModules([input], {
      rootDir,
      outDir,
      traceIncludeRoots: ["node_modules/@fixture/subpath-framework"],
      traceInclude: ["@fixture/subpath-native/sub"],
    });

    // The whole package is copied even though only its subpath was requested.
    const nativeDir = path.join(outDir, "node_modules", "@fixture", "subpath-native");
    await expect(stat(path.join(nativeDir, "index.mjs"))).resolves.toBeTruthy();
    await expect(stat(path.join(nativeDir, "sub.mjs"))).resolves.toBeTruthy();
  });

  // Regression for https://github.com/unjs/nf3/issues/47
  // `@fixture/native-libvips` mirrors `@img/sharp-libvips-*`: it is declared only
  // as an `optionalDependency` (loaded at runtime via native `@rpath` links, with
  // no JS import) and ships a restrictive `exports` map that omits both `.` and
  // `./package.json`. Resolving `<dep>/package.json` therefore fails, so the dep
  // must be discovered by walking `node_modules` and copied into the output.
  it("traces optionalDependencies with a restrictive exports map", async () => {
    const input = fileURLToPath(new URL("fixture/native.mjs", import.meta.url));
    const outDir = fileURLToPath(new URL("dist/native", import.meta.url));

    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    await cp(input, `${outDir}/native.mjs`);

    await traceNodeModules([input], { outDir });

    const libvipsDir = path.join(outDir, "node_modules", "@fixture", "native-libvips");

    // The manifest is copied even though it is not exposed via `exports`.
    expect(await readFile(path.join(libvipsDir, "package.json"), "utf8")).toContain(
      "@fixture/native-libvips",
    );
    // The native binary (the whole point of the package) must be copied too.
    await expect(stat(path.join(libvipsDir, "lib", "libvips.node"))).resolves.toBeTruthy();
  });
});

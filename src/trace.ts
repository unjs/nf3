import * as fsp from "node:fs/promises";
import nft from "@vercel/nft";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "pathe";
import semverLt from "semver/functions/lt.js";
import { resolveModulePath } from "exsolve";
import {
  importPkgName,
  isWindows,
  parseNodeModulePath,
  readJSON,
  resolvePackageDir,
  writeJSON,
} from "./_utils.ts";

import type { Stats } from "node:fs";
import type { NodeFileTraceOptions } from "@vercel/nft";
import type { PackageJson } from "pkg-types";
import type { ExternalsTraceOptions, TracedFile, TracedLayout, TracedPackage } from "./types.ts";
export type { ExternalsTraceOptions } from "./types.ts";

// Use the CJS default (whole `module.exports`) rather than a named import.
// `@vercel/nft` is CommonJS and gets minified when bundled into dist; a named
// `import { nodeFileTrace }` relies on Node's cjs-module-lexer detecting the
// export from minified text, which fails on older Node versions (see #52).
const { nodeFileTrace, resolve: nftResolve } = nft;

export const DEFAULT_CONDITIONS = ["node", "import", "default"];

const JS_FILE_RE = /\.(?:c|m)?js$/;
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/i;
const BINARY_PROBE_BYTES = 4096;

// Bounds concurrent filesystem operations (copy/read/write) to avoid EMFILE
// while still overlapping I/O latency across the many small files we copy.
const FS_CONCURRENCY = 32;

export async function traceNodeModules(
  input: string[],
  opts: ExternalsTraceOptions,
): Promise<TracedLayout> {
  const rootDir = resolve(opts.rootDir || ".");

  // Absolute `traceInclude` entries are traced directly. Bare package names are
  // resolved later against the traced package roots (see below) to avoid
  // resolving against the potentially large `input` file list.
  const allInput = [...input, ...(opts.traceInclude || []).filter((n) => isAbsolute(n))];

  await opts?.hooks?.traceStart?.(allInput);

  // Resolve the trace base once and reuse it everywhere: the primary trace, the
  // follow-up transitive trace, and reason-path resolution (`resolveTracedPath`)
  // must all agree on it. Deriving it separately let an explicit `nft.base: ""`
  // reach `nodeFileTrace` while path resolution silently fell back to "/".
  const base = opts.nft?.base ?? "/";

  // Shared nft options so the primary trace and the follow-up transitive trace
  // (for force-included packages, below) resolve modules identically.
  const nftOptions: NodeFileTraceOptions = {
    exportsOnly: true,
    processCwd: rootDir,
    // https://github.com/nitrojs/nitro/pull/1562
    conditions: (opts.conditions || DEFAULT_CONDITIONS).filter(
      (c) => !["require", "import", "default"].includes(c),
    ),
    ...opts.nft,
    base,
  };

  // nft's `exports`/`imports` wildcard matching only handles keys that *end* in
  // `*`, so pattern keys with a trailer (`"#*.js": "./runtime/*.js"`) never match
  // and the target is silently left out of the output. Rather than patching nft,
  // fall back to exsolve — which implements the Node resolution algorithm — for
  // anything nft fails on. Purely additive: nft stays the primary resolver, so
  // this only ever turns a "Failed to resolve dependency" warning into a
  // resolved file, and becomes a no-op once nft fixes its matching upstream.
  // https://github.com/unjs/nf3/pull/66
  nftOptions.resolve ??= async (id, parent, job, cjsResolve) => {
    try {
      return await nftResolve(id, parent, job, cjsResolve);
    } catch (error) {
      // nft derives `import`/`require` from the resolution mode instead of
      // keeping them in `conditions` (both treat `default` as always matching),
      // so re-add the one that applies here.
      const resolved = resolveModulePath(id, {
        from: parent,
        conditions: [...(nftOptions.conditions || []), cjsResolve ? "require" : "import"],
        try: true,
      });
      if (!resolved) {
        throw error;
      }
      // Match nft's own resolver, which realpaths results so symlinked (pnpm)
      // layouts collapse to one instance and the link itself gets emitted.
      return job.realpath(resolved, parent);
    }
  };

  // The running Node.js binary. When Node.js is installed as a package (pnpm
  // runtime / `devEngines.runtime`) it lives inside `node_modules`, and a traced
  // package referencing it would make nft emit the build's own executable as an
  // asset. Compared by realpath, so symlinked (pnpm) references match too.
  // https://github.com/nitrojs/nitro/pull/5294
  const execPath = await resolveTracedPath(base, process.execPath).catch(() => undefined);
  const execPaths = execPath
    ? [execPath, normalize(process.execPath)]
    : [normalize(process.execPath)];

  // Skip reading `process.execPath` and binary assets as UTF-8: nft routes
  // extensionless assets (e.g. `/proc/self/exe`, native binaries) into `emitDependency`.
  const limitProbe = createLimiter(FS_CONCURRENCY);
  nftOptions.readFile ??= function (this: NftJobLike, filePath: string) {
    return readTraceFile(this, filePath, execPaths, limitProbe);
  };

  // Trace used files using nft
  const traceResult = await nodeFileTrace([...allInput], nftOptions);

  await opts?.hooks?.traceResult?.(traceResult);

  // Resolve traced files
  const tracedFiles = await resolveTracedFiles(traceResult, base, { execPath });

  // Resolve traced packages
  const tracedPackages: Record<string, TracedPackage> = {};
  const pkgCache: Map<string, PackageJson> = new Map();
  // Every file already assigned to a package, so the follow-up transitive trace
  // for force-included packages (below) does not re-add duplicates.
  const seenFiles = new Set<string>();
  await indexTracedFiles(Object.values(tracedFiles), {
    tracedFiles,
    tracedPackages,
    pkgCache,
    seenFiles,
    fullTraceInclude: opts.fullTraceInclude,
  });

  // JS files of force-included packages, traced transitively below so their
  // runtime dependencies get copied too.
  const transitiveInput: string[] = [];

  // Force-trace explicitly requested packages (`traceInclude`) that may not be
  // statically reachable (e.g. native deps loaded dynamically). Each name is
  // resolved from the roots of traced packages that declare it as a dependency,
  // falling back to `rootDir` for app-level deps no traced package declares.
  // Driving this off declared dependencies (instead of trying every name against
  // every root) keeps it cheap even when a large allowlist is passed.
  // https://github.com/unjs/nf3/issues/49
  // Normalize non-absolute entries to their bare package name: entries are
  // matched against declared dependency *names*, so a subpath entry like
  // `sharp/wasm` (the exact import specifier that failed to resolve — a natural
  // thing to pass) would otherwise never match a declarer and be silently
  // dropped under pnpm's non-hoisted layout. Whole-package copy is the
  // established semantics, so collapsing the subpath matches intent.
  // https://github.com/unjs/nf3/issues/60
  const traceIncludeSet = new Set(
    (opts.traceInclude || []).filter((n) => !isAbsolute(n)).map((n) => importPkgName(n) || n),
  );
  if (traceIncludeSet.size > 0) {
    // Collect the roots of traced packages that declare each requested name.
    const declarerRoots = new Map<string, Set<string>>(
      [...traceIncludeSet].map((name) => [name, new Set<string>()]),
    );
    const addDeclarer = (pkgJSON: PackageJson | null | undefined, root: string) => {
      if (!pkgJSON) {
        return;
      }
      const deps = {
        ...pkgJSON.dependencies,
        ...pkgJSON.peerDependencies,
        ...pkgJSON.optionalDependencies,
      };
      for (const depName of Object.keys(deps)) {
        declarerRoots.get(depName)?.add(root);
      }
    };
    for (const tracedPackage of Object.values(tracedPackages)) {
      for (const versionEntry of Object.values(tracedPackage.versions)) {
        addDeclarer(versionEntry.pkgJSON, versionEntry.path);
      }
    }
    // Caller-provided roots of packages that are bundled (not traced) but still
    // declare `traceInclude` names — e.g. a package the caller bundles that
    // dynamically loads a native dependency. Without these, such names only
    // resolve from `rootDir`, which fails under pnpm's non-hoisted layout.
    // Normalize against `rootDir` so relative roots resolve predictably (an
    // unresolved relative path would read the wrong `package.json` and be a
    // silent no-op). Reads are independent, so run them concurrently.
    const includeRoots = [...new Set(opts.traceIncludeRoots || [])].map((root) =>
      resolve(rootDir, root),
    );
    await Promise.all(
      includeRoots.map(async (root) => {
        const pkgJSON = await readJSON(join(root, "package.json")).catch(() => null);
        addDeclarer(pkgJSON, root);
      }),
    );
    // Resolve `traceInclude` names with a permissive superset of the caller's
    // conditions. `traceInclude` only needs to *locate* a package to copy it, so
    // widening conditions never changes runtime behaviour — but resolving with
    // the raw caller conditions (e.g. Nitro's `["node"]`) silently drops packages
    // whose `exports` are keyed only by `import`/`require`, with no top-level
    // `default` or `./package.json` export. https://github.com/unjs/nf3/issues/57
    const includeConditions = [
      ...new Set([...(opts.conditions || DEFAULT_CONDITIONS), "import", "require", "default"]),
    ];
    for (const [name, roots] of declarerRoots) {
      if (tracedPackages[name]) {
        continue;
      }
      // Resolve from a declaring package's root first so we pick the instance the
      // dependent actually uses (correct version, and pnpm's non-hoisted nested
      // location). `rootDir` is only a fallback — otherwise an unrelated copy
      // hoisted at the root could shadow the dependent's real dependency.
      let depPath: string | undefined;
      for (const from of [...roots, rootDir]) {
        // Resolve the bare name (then derive the package root below). Resolving
        // `<name>/package.json` directly is unreliable since a package's
        // `exports` map usually does not expose it.
        const resolved =
          resolveModulePath(name, { try: true, from, conditions: includeConditions }) ||
          resolveModulePath(name + "/package.json", { try: true, from });
        if (resolved) {
          const { dir, name: resolvedName } = parseNodeModulePath(resolved);
          if (dir && resolvedName) {
            depPath = join(dir, resolvedName);
            break;
          }
        }
        // Fall back to locating the package directory on disk. Covers packages
        // whose `exports` map omits both `.` and `./package.json` (e.g. the
        // `native-libvips` shape), which the resolver above cannot find — the
        // same disk-walk fallback used for optionalDependencies below.
        depPath = await resolvePackageDir(name, from);
        if (depPath) {
          break;
        }
      }
      if (!depPath) {
        // An explicit `traceInclude` entry that resolves from no root is a
        // "this must be in the output" instruction gone unhonored — warn rather
        // than turn a build-time problem into a silent production runtime crash.
        console.warn(
          `nf3: could not resolve \`traceInclude\` entry ${JSON.stringify(name)} from any root`,
        );
        continue;
      }
      const depPkgJSON = await readJSON(join(depPath, "package.json")).catch(() => null);
      if (!depPkgJSON) {
        continue;
      }
      const depVersion = depPkgJSON.version || "0.0.0";
      // Full-trace copy all files (native deps load binaries dynamically, so an
      // nft trace would miss them). Added before the optionalDependencies pass
      // below so platform-specific bindings are picked up too.
      const files = await listPkgFiles(depPath);
      tracedPackages[name] = {
        name,
        versions: {
          [depVersion]: {
            path: depPath,
            files,
            pkgJSON: depPkgJSON,
          },
        },
      };
      // The package's own files are copied wholesale, but nft never followed
      // their imports — so queue its runtime entry points for a transitive trace
      // (below) to pull in runtime deps (e.g. `meriyah` for orchestrion). Only
      // declared entries are followed: tracing every shipped `.js` would also
      // follow imports from dev-only files (tests, `*.config.mjs`, build scripts)
      // and drag their devDependencies into the output. Empty ⇒ fall back to all
      // JS files (packages with no declared entry still need their deps traced).
      const entryFiles = pkgEntryFiles(depPkgJSON, depPath, files);
      for (const file of files) {
        // Realpath every file into `seenFiles` (not just the raw path) so the
        // transitive trace below — which reports canonical realpath keys — does
        // not re-index and re-copy the package's own files under symlinked
        // (pnpm) layouts, where the raw and canonical paths differ.
        const path = await resolveTracedPath(base, file);
        seenFiles.add(file);
        if (path) {
          seenFiles.add(path);
        }
        if (!JS_FILE_RE.test(file)) {
          continue;
        }
        if (entryFiles.size === 0 || entryFiles.has(file)) {
          transitiveInput.push(file);
        }
        // Register the JS file in `tracedFiles` under its canonical (realpath)
        // key. Transitive deps discovered below record their parent as one of
        // these files, and `findPackageParents` resolves parents through
        // `tracedFiles`; without this the force-included package is dropped as a
        // parent, so multi-version dedup never links the dep under it and it
        // resolves to whichever version got hoisted at runtime.
        if (path) {
          tracedFiles[path] = {
            path,
            parents: [],
            subpath: parseNodeModulePath(path).subpath,
            pkgName: name,
            pkgVersion: depVersion,
            pkgPath: depPath,
          } as TracedFile;
        }
      }
    }
  }

  // Follow transitive dependencies of force-included packages. Runs before the
  // optionalDependencies pass so newly discovered packages get their optional
  // (native) deps auto-included too. https://github.com/nodejs/orchestrion-js/issues/80
  if (transitiveInput.length > 0) {
    try {
      const transitiveResult = await nodeFileTrace(transitiveInput, nftOptions);
      // Pass `seenFiles` so already-indexed files are dropped before the
      // realpath/stat work in `resolveTracedFiles`, not after.
      const transitiveFiles = await resolveTracedFiles(transitiveResult, base, {
        seen: seenFiles,
        execPath,
      });
      await indexTracedFiles(Object.values(transitiveFiles), {
        tracedFiles,
        tracedPackages,
        pkgCache,
        seenFiles,
        fullTraceInclude: opts.fullTraceInclude,
      });
    } catch (error) {
      // The follow-up trace parses the force-included packages' JS through nft.
      // A parser/resolver failure there must not abort the whole build — the
      // packages themselves are still copied wholesale, so degrade to the
      // pre-transitive behaviour instead of throwing.
      console.error(
        "nf3: failed to trace transitive dependencies of `traceInclude` packages",
        error,
      );
    }
  }

  await opts?.hooks?.tracedFiles?.(tracedFiles);

  // Auto-detect and full-trace optionalDependencies (e.g. platform-specific native bindings)
  for (const tracedPackage of Object.values(tracedPackages)) {
    for (const versionEntry of Object.values(tracedPackage.versions)) {
      const optionalDeps = versionEntry.pkgJSON.optionalDependencies;
      if (!optionalDeps) {
        continue;
      }
      for (const depName of Object.keys(optionalDeps)) {
        if (tracedPackages[depName]) {
          continue;
        }
        // Resolve the optional dep from the parent package's location.
        // Resolving `<dep>/package.json` through the module resolver fails for
        // packages that ship a restrictive `exports` map omitting `./package.json`
        // (e.g. `@img/sharp-libvips-*`, required at runtime via `@rpath` links in
        // sharp's native addon). When the resolver fails, fall back to locating the
        // package directory on disk so the dep is still copied into the output.
        const resolved = resolveModulePath(depName + "/package.json", {
          try: true,
          from: versionEntry.path,
        });
        const depPath = resolved
          ? dirname(resolved)
          : await resolvePackageDir(depName, versionEntry.path);
        if (!depPath) {
          continue;
        }
        const depPkgJSON = await readJSON(join(depPath, "package.json")).catch(() => null);
        if (!depPkgJSON) {
          continue;
        }
        const depVersion = depPkgJSON.version || "0.0.0";
        // Full-trace copy all files from this package
        const files = await listPkgFiles(depPath);
        tracedPackages[depName] = {
          name: depName,
          versions: {
            [depVersion]: {
              path: depPath,
              files,
              pkgJSON: depPkgJSON,
            },
          },
        };
      }
    }
  }

  // Auto-include .node binary files for packages that use dynamic native loading
  // (node-gyp-build, bindings, prebuild-install, node-pre-gyp)
  // Matches node-gyp-build, node-gyp-build-optional-packages, bindings,
  // prebuild-install, node-pre-gyp (and scoped forks like @mapbox/node-pre-gyp)
  const nativeLoaderRE =
    /(?:^|\/)(node-gyp-build(?:-optional-packages)?|bindings|prebuild-install|node-pre-gyp)$/;
  for (const tracedPackage of Object.values(tracedPackages)) {
    for (const versionEntry of Object.values(tracedPackage.versions)) {
      const deps = {
        ...versionEntry.pkgJSON.dependencies,
        ...versionEntry.pkgJSON.devDependencies,
      };
      const hasNativeLoader = Object.keys(deps).some((d) => nativeLoaderRE.test(d));
      if (!hasNativeLoader && !versionEntry.pkgJSON.gypfile) {
        const install = versionEntry.pkgJSON.scripts?.install;
        if (!install || !/node-gyp|pre-gyp|prebuild|napi/.test(install)) {
          continue;
        }
      }
      // Glob for .node files and prebuilds that weren't statically traced
      if (fsp.glob) {
        const existing = new Set(versionEntry.files);
        for await (const file of fsp.glob("**/*.node", {
          cwd: versionEntry.path,
          exclude: (name) => name === "node_modules",
        })) {
          const fullPath = join(versionEntry.path, file);
          if (!existing.has(fullPath) && (await isFile(fullPath))) {
            existing.add(fullPath);
            versionEntry.files.push(fullPath);
          }
        }
      }
    }
  }

  await opts?.hooks?.tracedPackages?.(tracedPackages);

  const usedAliases: Record<string, string> = {};

  // Links (`[from, to, replace?]`) are created once every package is written.
  type Link = [from: string, to: string, replace?: boolean];
  const links: Link[] = [];

  const outDir = resolve(rootDir, opts.outDir || "dist", "node_modules");

  // Bound all fs operations through a single shared limiter so that nested
  // parallelism (files within a package × packages in parallel) can't exhaust
  // file descriptors.
  const limitFS = createLimiter(FS_CONCURRENCY);

  // The set of transformers that have a handler is constant across the run; only
  // their per-file `filter(src)` must be re-evaluated. Precompute once.
  const activeTransforms = (opts.transform || []).filter((t) => t?.handler);

  // Deduplicate `mkdir` across files that share a target directory. Caching the
  // promise (not just a flag) also collapses concurrent creations of the same dir.
  const dirPromises = new Map<string, Promise<void>>();
  const ensureDir = (dir: string): Promise<void> => {
    let p = dirPromises.get(dir);
    if (!p) {
      p = fsp.mkdir(dir, { recursive: true }).then(() => {});
      dirPromises.set(dir, p);
    }
    return p;
  };

  const writePackage = async (name: string, version: string, _pkgPath?: string) => {
    // Find pkg
    const pkg = tracedPackages[name]!;
    const pkgPath = _pkgPath || pkg.name;

    // Copy files concurrently under the shared fs limiter. The same version can
    // be installed at several paths, whose files share a `dst`: copy each subpath
    // once, as concurrent copies to one file fail with EBUSY on Windows.
    const copiedSubpaths = new Set<string>();
    await Promise.all(
      pkg.versions[version]!.files.map((src) =>
        limitFS(async () => {
          // Traced files carry the subpath within the package that owns them (see `parseOwningNodeModulePath`).
          const subpath = tracedFiles[src]?.subpath ?? parseNodeModulePath(src).subpath;
          if (!subpath || copiedSubpaths.has(subpath)) {
            return;
          }
          copiedSubpaths.add(subpath);
          const dst = resolve(outDir, pkgPath, subpath);
          await ensureDir(dirname(dst));

          const transformers = activeTransforms.filter((t) => t.filter?.(src));
          const transformed = transformers.length > 0;
          if (transformed) {
            let content = await fsp.readFile(src, "utf8");
            for (const transformer of transformers) {
              content = (await transformer.handler(content, src)) ?? content;
            }
            await fsp.writeFile(dst, content, "utf8");
          } else {
            await fsp.copyFile(src, dst);
          }
          if (opts.chmod === true) {
            // Preserve original permissions. `copyFile` already copies the source
            // mode, so only the transform branch (`writeFile`, which creates the
            // file with default perms) needs an explicit copy of the source mode.
            if (transformed) {
              await fsp.chmod(dst, (await fsp.stat(src)).mode & 0o777);
            }
          } else if (opts.chmod) {
            await fsp.chmod(dst, opts.chmod);
          }
        }),
      ),
    );

    // Copy package.json. Clone (shallow, with a deep-cloned `exports`) so the
    // production-condition rewrite never mutates the object cached in
    // `tracedPackages`/`pkgCache`.
    const cachedPkgJSON = pkg.versions[version]!.pkgJSON;
    const pkgJSON = cachedPkgJSON.exports
      ? { ...cachedPkgJSON, exports: structuredClone(cachedPkgJSON.exports) }
      : cachedPkgJSON;
    if (pkgJSON.exports) {
      applyProductionCondition(pkgJSON.exports);
    }
    const pkgJSONPath = join(outDir, pkgPath, "package.json");
    await ensureDir(dirname(pkgJSONPath));
    await fsp.writeFile(pkgJSONPath, JSON.stringify(pkgJSON, null, 2), "utf8");

    // Link aliases
    if (opts.traceAlias && opts.traceAlias[pkgPath]) {
      usedAliases[opts.traceAlias[pkgPath]] = version;
      links.push([pkgPath, opts.traceAlias[pkgPath]]);
    }
  };

  const linkPackage = async (from: string, to: string, replace?: boolean) => {
    const src = join(outDir, from);
    const dst = join(outDir, to);
    const dstStat = await fsp.lstat(dst).catch(() => null);
    if (dstStat) {
      if (!replace) {
        return;
      }
      await fsp.rm(dst, { recursive: true, force: true });
    }
    await fsp.mkdir(dirname(dst), { recursive: true });

    const target = relative(dirname(dst), src);
    if (isWindows) {
      // A junction stores an absolute target, so prebuilt output moved to
      // another machine cannot resolve it (#87). A relative directory symlink
      // stays portable, but creating one requires Developer Mode or elevation;
      // fall back to copying the package when that is not available.
      try {
        await fsp.symlink(target, dst, "dir");
      } catch {
        // Dereference nested links: a copied link would otherwise be relative to
        // its old location inside `.nf3/` and resolve to nothing.
        await fsp.cp(src, dst, { recursive: true, dereference: true });
      }
      return;
    }

    await fsp.symlink(target, dst, "dir").catch((error) => {
      if (error.code !== "EEXIST") {
        console.error("Cannot link", from, "to", to, error);
      }
    });
  };

  // Parent packages (`name@version`) of a version, each with the subpaths it is linked at in their output
  const findPackageParents = (pkg: TracedPackage, version: string) => {
    const parents = new Map<string, Set<string>>();
    const seen = new Set<string>();
    for (const path of pkg.versions[version]!.files) {
      const file = tracedFiles[path];
      for (const parentPath of file?.parents || []) {
        const parentFile = tracedFiles[parentPath];
        if (!parentFile || parentFile.pkgName === pkg.name) {
          continue;
        }
        const parentPkg = `${parentFile.pkgName}@${parentFile.pkgVersion}`;
        let subpaths = parents.get(parentPkg);
        if (!subpaths) {
          parents.set(parentPkg, (subpaths = new Set()));
        }
        // Relative to the install of the parent that imports it: one version can be installed at several paths
        const key = `${parentFile.pkgPath}\0${file!.pkgPath}`;
        if (!seen.has(key)) {
          seen.add(key);
          const parentFiles =
            tracedPackages[parentFile.pkgName]?.versions[parentFile.pkgVersion!]?.files || [];
          subpaths.add(linkSubpath(pkg.name, file!.pkgPath, parentFile.pkgPath, parentFiles));
        }
      }
    }
    return parents;
  };

  // Analyze dependency tree
  const multiVersionPkgs: Record<string, { [version: string]: Map<string, Set<string>> }> = {};
  const singleVersionPackages: string[] = [];
  for (const tracedPackage of Object.values(tracedPackages)) {
    const versions = Object.keys(tracedPackage.versions);
    if (versions.length === 1) {
      singleVersionPackages.push(tracedPackage.name);
      continue;
    }
    multiVersionPkgs[tracedPackage.name] = {};
    for (const version of versions) {
      multiVersionPkgs[tracedPackage.name]![version] = findPackageParents(tracedPackage, version);
    }
  }

  // Final output layout, reported back to the caller (return value and
  // `tracedLayout` hook) so it can map each traced version to its output path.
  const layout: TracedLayout = { packages: {}, files: {} };
  const realPkgPath = async (path: string) => (await resolveTracedPath(base, path)) || path;

  // Directly write single version packages
  await Promise.all(
    singleVersionPackages.map(async (pkgName) => {
      const pkg = tracedPackages[pkgName]!;
      const version = Object.keys(pkg.versions)[0]!;
      layout.packages[pkgName] = {
        name: pkgName,
        hoisted: version,
        versions: {
          [version]: {
            path: await realPkgPath(pkg.versions[version]!.path),
            outPath: `node_modules/${pkgName}`,
            hoisted: true,
          },
        },
      };
      return writePackage(pkgName, version);
    }),
  );

  // Write packages with multiple versions. Different package names write to
  // disjoint output paths, so process them concurrently. Versions within one
  // name stay sequential for a deterministic write order.
  await Promise.all(
    Object.entries(multiVersionPkgs).map(async ([pkgName, pkgVersions]) => {
      const pkg = tracedPackages[pkgName]!;
      const realPaths = Object.fromEntries(
        await Promise.all(
          Object.keys(pkgVersions).map(
            async (v) => [v, await realPkgPath(pkg.versions[v]!.path)] as const,
          ),
        ),
      );
      // The version Node.js resolves from `rootDir` is what bundled root-level
      // code expects behind the bare specifier (versions only imported by
      // bundled code have no traced parents to break the tie otherwise).
      // Compared by version (not path) since the same version can be installed
      // in several places, and only one of them is recorded.
      const rootPkgDir = await resolvePackageDir(pkgName, rootDir);
      const rootVersion =
        rootPkgDir &&
        ((await readJSON(join(rootPkgDir, "package.json")).catch(() => null))?.version || "0.0.0");
      const versionEntries = Object.entries(pkgVersions).sort(([v1, p1], [v2, p2]) => {
        // 1. Most dependants to be hoisted (0 parents = root-level = most implicit dependants)
        const d1 = p1.size === 0 ? Infinity : p1.size;
        const d2 = p2.size === 0 ? Infinity : p2.size;
        if (d1 !== d2) {
          return d2 - d1;
        }
        // 2. Version resolvable from `rootDir` to be hoisted
        const r1 = v1 === rootVersion;
        const r2 = v2 === rootVersion;
        if (r1 !== r2) {
          return r1 ? -1 : 1;
        }
        // 3. Newest version to be hoisted
        return compareVersions(v1, v2);
      });
      layout.packages[pkgName] = {
        name: pkgName,
        hoisted: versionEntries[0]![0],
        versions: Object.fromEntries(
          versionEntries.map(([version], index) => [
            version,
            {
              path: realPaths[version]!,
              outPath: `node_modules/.nf3/${pkgName}@${version}`,
              hoisted: index === 0,
            },
          ]),
        ),
      };
      // Link the hoisted version to the top level (for indirect bundle deps),
      // replacing any stale link or copy from a previous build.
      links.push([`.nf3/${pkgName}@${versionEntries[0]![0]}`, pkgName, true]);
      for (const [version, parents] of versionEntries) {
        // Write each version into node_modules/.nf3/{name}@{version}
        await writePackage(pkgName, version, `.nf3/${pkgName}@${version}`);
        // Link to parent packages, at each place their files import this version from
        for (const [parentPkg, subpaths] of parents) {
          const parentPkgName = parentPkg.replace(/@[^@]+$/, "");
          for (const subpath of subpaths) {
            links.push([
              `.nf3/${pkgName}@${version}`,
              multiVersionPkgs[parentPkgName]
                ? `.nf3/${parentPkg}/${subpath}`
                : `${parentPkgName}/${subpath}`,
            ]);
          }
        }
      }
    }),
  );

  // On Windows a link may fall back to a copy, which snapshots its source: create
  // the links nested inside a package before linking the package itself, so the
  // copy resolves the right versions (a dependency cycle is linked as is).
  const linked = new Map<Link, Promise<void>>();
  const link = (entry: Link): Promise<void> => {
    let promise = linked.get(entry);
    if (!promise) {
      linked.set(entry, Promise.resolve()); // breaks dependency cycles
      const [from, to, replace] = entry;
      const nested = links.filter(([, dst]) => dst.startsWith(`${from}/`));
      promise = Promise.all(nested.map(link)).then(() => linkPackage(from, to, replace));
      linked.set(entry, promise);
    }
    return promise;
  };
  await Promise.all(links.map(link));

  // Write an informative package.json
  if (opts.writePackageJson) {
    await writeJSON(resolve(outDir, "../package.json"), {
      name: "traced-node-modules",
      version: "1.0.0",
      type: "module",
      private: true,
      dependencies: Object.fromEntries(
        [
          ...Object.values(layout.packages).map((pkg) => [pkg.name, pkg.hoisted]),
          ...Object.entries(usedAliases),
        ].sort(([a], [b]) => a!.localeCompare(b!)),
      ),
    });
  }

  // Map input files to their output location
  // nft resolves (relative) inputs against `process.cwd()`, not `base`
  const inputPaths = await Promise.all(
    allInput.map((file) => resolveTracedPath(process.cwd(), file)),
  );
  for (const [i, file] of allInput.entries()) {
    const tracedFile = inputPaths[i] && tracedFiles[inputPaths[i]];
    const outPath =
      tracedFile && layout.packages[tracedFile.pkgName]?.versions[tracedFile.pkgVersion]?.outPath;
    if (outPath && tracedFile.subpath) {
      layout.files[file] = `${outPath}/${tracedFile.subpath}`;
    }
  }

  await opts?.hooks?.tracedLayout?.(layout);

  return layout;
}

async function resolveTracedPath(base: string, p: string) {
  try {
    return normalize(await fsp.realpath(resolve(base, p)));
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

/** Turn an nft trace result into a `path -> TracedFile` map (node_modules only). */
async function resolveTracedFiles(
  traceResult: Awaited<ReturnType<typeof nodeFileTrace>>,
  base: string,
  opts: {
    /** Files already assigned to a package, skipped. */
    seen?: Set<string>;
    /** Realpath of the running Node.js binary, never traced. */
    execPath?: string;
  } = {},
): Promise<Record<string, TracedFile>> {
  const { seen, execPath } = opts;
  // Memoize path resolution: parents are themselves traced files and a popular
  // module is the parent of many files, so the same path would otherwise be
  // `realpath`'d many times over.
  const resolveCache = new Map<string, Promise<string | undefined>>();
  const hasPackageJSONCache = new Map<string, Promise<boolean>>();
  const hasPackageJSON = (dir: string): Promise<boolean> => {
    let cached = hasPackageJSONCache.get(dir);
    if (!cached) {
      // A file directly in `node_modules` (`ENOTDIR`) has no `package.json` either.
      cached = isFile(join(dir, "package.json")).catch((error) => {
        if (error?.code === "ENOTDIR") {
          return false;
        }
        throw error;
      });
      hasPackageJSONCache.set(dir, cached);
    }
    return cached;
  };
  const resolve1 = (p: string): Promise<string | undefined> => {
    let cached = resolveCache.get(p);
    if (!cached) {
      cached = resolveTracedPath(base, p);
      resolveCache.set(p, cached);
    }
    return cached;
  };
  return Object.fromEntries(
    (await Promise.all(
      [...traceResult.reasons.entries()].map(async ([_path, reasons]) => {
        if (reasons.ignored) {
          return;
        }
        const path = await resolve1(_path);
        if (!path?.includes("node_modules") || path === execPath) {
          return;
        }
        // Skip files already assigned to a package (e.g. by the primary trace)
        // before the remaining stat/realpath work below.
        if (seen?.has(path)) {
          return;
        }
        if (!(await isFile(path))) {
          return;
        }
        const {
          dir: baseDir,
          name: pkgName,
          subpath,
        } = await parseOwningNodeModulePath(path, hasPackageJSON);
        if (!baseDir || !pkgName) {
          return;
        }
        const pkgPath = join(baseDir, pkgName);
        const parents = (await Promise.all([...reasons.parents].map((p) => resolve1(p)))).filter(
          (p): p is string => p !== undefined,
        );
        const tracedFile = { path, parents, subpath, pkgName, pkgPath } as TracedFile;
        return [path, tracedFile];
      }),
    ).then((r) => r.filter(Boolean))) as [string, TracedFile][],
  );
}

/**
 * Group traced files into `tracedPackages` by name/version. Idempotent across
 * calls via `seenFiles`, so a follow-up transitive trace can merge new files
 * without re-adding ones already assigned.
 */
async function indexTracedFiles(
  files: TracedFile[],
  ctx: {
    tracedFiles: Record<string, TracedFile>;
    tracedPackages: Record<string, TracedPackage>;
    pkgCache: Map<string, PackageJson>;
    seenFiles: Set<string>;
    fullTraceInclude: ExternalsTraceOptions["fullTraceInclude"];
  },
) {
  const { tracedFiles, tracedPackages, pkgCache, seenFiles, fullTraceInclude } = ctx;
  for (const tracedFile of files) {
    if (seenFiles.has(tracedFile.path)) {
      continue;
    }
    seenFiles.add(tracedFile.path);
    tracedFiles[tracedFile.path] = tracedFile;

    // Use `node_modules/{name}` in path as name to support aliases
    const pkgName = tracedFile.pkgName;
    let tracedPackage = tracedPackages[pkgName];
    let pkgJSON = pkgCache.get(tracedFile.pkgPath) as PackageJson;
    if (!pkgJSON) {
      pkgJSON = await readJSON(join(tracedFile.pkgPath, "package.json")).catch(() => {
        return { name: pkgName, version: "0.0.0" };
      });
      pkgCache.set(tracedFile.pkgPath, pkgJSON);
    }

    if (!tracedPackage) {
      tracedPackage = {
        name: pkgName,
        versions: {},
      };
      tracedPackages[pkgName] = tracedPackage;
    }
    let tracedPackageVersion = tracedPackage.versions[pkgJSON.version || "0.0.0"];
    if (!tracedPackageVersion) {
      tracedPackageVersion = {
        path: tracedFile.pkgPath,
        files: [],
        pkgJSON,
      };
      tracedPackage.versions[pkgJSON.version || "0.0.0"] = tracedPackageVersion;

      const fullTraceEntry = resolveFullTraceEntry(fullTraceInclude, pkgName);
      if (fullTraceEntry) {
        if (fullTraceEntry.glob) {
          if (!fsp.glob) {
            throw new Error(
              "`fullTraceInclude` glob requires Node.js >= 22.0.0 (fs.promises.glob)",
            );
          }
          for await (const file of fsp.glob(fullTraceEntry.glob, {
            cwd: tracedFile.pkgPath,
            exclude: (name) => name === "node_modules",
          })) {
            const fullPath = join(tracedFile.pkgPath, file);
            if (await isFile(fullPath)) {
              tracedPackageVersion.files.push(fullPath);
            }
          }
        } else {
          tracedPackageVersion.files.push(...(await listPkgFiles(tracedFile.pkgPath)));
        }
      }
    }
    tracedPackageVersion.files.push(tracedFile.path);
    tracedFile.pkgName = pkgName;
    // Default to "0.0.0" to match the version key used above; leaving this
    // undefined makes `findPackageParents` emit `name@undefined` targets that
    // point at a nonexistent `.nf3/name@undefined` dir (broken symlinks).
    tracedFile.pkgVersion = pkgJSON.version || "0.0.0";
  }
}

// Minimal bounded-concurrency runner (no dependency). Runs at most
// `concurrency` tasks at once, queueing the rest, and propagates task errors.
function createLimiter(concurrency: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return function limit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            active--;
            queue.shift()?.();
          });
      };
      if (active < concurrency) {
        run();
      } else {
        queue.push(run);
      }
    });
  };
}

function compareVersions(v1 = "0.0.0", v2 = "0.0.0") {
  try {
    return semverLt(v1, v2, { loose: true }) ? 1 : -1;
  } catch {
    return v1.localeCompare(v2);
  }
}

export function applyProductionCondition(exports: PackageJson["exports"]) {
  if (!exports || typeof exports === "string" || Array.isArray(exports) /* TODO: unhandled */) {
    return;
  }
  if ("production" in exports) {
    if (typeof exports.production === "string") {
      exports.default = exports.production;
    } else {
      Object.assign(exports, exports.production);
    }
  }
  for (const key in exports) {
    if (key === "production") continue;
    applyProductionCondition(exports[key as keyof typeof exports]);
  }
}

function resolveFullTraceEntry(
  entries: ExternalsTraceOptions["fullTraceInclude"],
  pkgName: string,
): { glob?: string } | undefined {
  if (!entries) {
    return undefined;
  }
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (entry === pkgName) {
        return {};
      }
    } else if (entry[0] === pkgName) {
      return entry[1];
    }
  }
  return undefined;
}

/** Collect every string leaf of a package.json `exports` field. */
function collectExportTargets(node: PackageJson["exports"], out: string[]) {
  if (typeof node === "string") {
    out.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) collectExportTargets(item, out);
  } else if (node && typeof node === "object") {
    for (const value of Object.values(node)) collectExportTargets(value, out);
  }
}

/**
 * Runtime entry points a package declares (`main`, `module`, `exports`, `bin`),
 * resolved to absolute paths and restricted to the JS files we are copying. Used
 * to seed the transitive trace so only entry-reachable imports are followed —
 * not imports from a package's dev/test/config files.
 */
function pkgEntryFiles(pkgJSON: PackageJson, pkgPath: string, files: string[]): Set<string> {
  const targets: string[] = [];
  if (typeof pkgJSON.main === "string") targets.push(pkgJSON.main);
  if (typeof pkgJSON.module === "string") targets.push(pkgJSON.module);
  collectExportTargets(pkgJSON.exports, targets);
  const bin = pkgJSON.bin;
  if (typeof bin === "string") {
    targets.push(bin);
  } else if (bin && typeof bin === "object") {
    for (const value of Object.values(bin)) {
      if (typeof value === "string") targets.push(value);
    }
  }
  const fileSet = new Set(files);
  const entries = new Set<string>();
  for (const target of targets) {
    const abs = join(pkgPath, target);
    if (JS_FILE_RE.test(abs) && fileSet.has(abs)) {
      entries.add(abs);
    }
  }
  return entries;
}

async function listPkgFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fsp.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    const fullPath = join(entry.parentPath, entry.name);
    const relPath = fullPath.slice(dir.length);
    if (relPath.split("/").includes("node_modules")) {
      continue;
    }
    if (entry.isFile() || (entry.isSymbolicLink() && (await isFile(fullPath)))) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * `parseNodeModulePath` for the package that owns `path`. A `node_modules/<name>` folder without its own
 * `package.json` inside another package's files (e.g. a dependency an unbundled build keeps in
 * `dist/node_modules`) belongs to that package, so its files keep their place under it and its relative imports
 * still resolve.
 */
async function parseOwningNodeModulePath(
  path: string,
  hasPackageJSON: (dir: string) => Promise<boolean>,
): Promise<{ dir?: string; name?: string; subpath?: string }> {
  const parsed = parseNodeModulePath(path);
  let { dir, name } = parsed;
  // `<pkg>/node_modules/<name>` (or `.pnpm/<id>/node_modules/<name>`) is an install location other packages
  // resolve from too: keep it a package. Checked first, as it needs no fs access and covers most paths.
  const outerOf = (dir: string) => {
    const outer = parseNodeModulePath(dir.replace(/[\\/]node_modules[\\/]$/, ""));
    return outer.subpath && !outer.name!.startsWith(".") ? outer : undefined;
  };
  if (!dir || !outerOf(dir)) {
    return parsed;
  }
  while (dir && name && !(await hasPackageJSON(join(dir, name)))) {
    const outer = outerOf(dir);
    if (!outer) {
      return parsed;
    }
    ({ dir, name } = outer);
  }
  // The nearest folder with a `package.json` owns it (the folder itself when it has one).
  return dir === parsed.dir ? parsed : { dir, name, subpath: relative(join(dir!, name!), path) };
}

/**
 * Where a dependency is linked in its parent's output: the place it has in the parent's own tree when it is
 * installed inside a folder the parent owns (e.g. under a vendored `dist/node_modules/<x>/node_modules`), else
 * `node_modules/<name>`.
 */
function linkSubpath(
  name: string,
  depPath: string,
  parentPath: string,
  parentFiles: string[],
): string {
  const fallback = `node_modules/${name}`;
  // Paths are normalized (pathe), so a prefix check tells whether it is installed inside the parent.
  if (!depPath.startsWith(`${parentPath}/`)) {
    return fallback;
  }
  const subpath = depPath.slice(parentPath.length + 1);
  if (subpath === fallback || !subpath.endsWith(`/${fallback}`)) {
    return fallback;
  }
  // The folder holding it must be part of the parent itself, not another package installed inside it.
  const ownerDir = `${parentPath}/${subpath.slice(0, -fallback.length)}`;
  return parentFiles.some((file) => file.startsWith(ownerDir)) ? subpath : fallback;
}

type NftJobLike = {
  stat?: (path: string) => Promise<Stats | null>;
  cachedFileSystem?: {
    readFile?: (path: string) => Promise<string | null>;
  };
};

function isSamePath(filePath: string, target: string): boolean {
  const normalized = normalize(filePath);
  return isWindows ? normalized.toLowerCase() === target.toLowerCase() : normalized === target;
}

function defaultReadFile(job: NftJobLike | undefined, filePath: string): Promise<string | null> {
  if (job?.cachedFileSystem?.readFile) {
    return job.cachedFileSystem.readFile(filePath);
  }
  return fsp.readFile(filePath, "utf8").catch((error: any) => {
    if (error?.code === "ENOENT" || error?.code === "EISDIR") {
      return null;
    }
    throw error;
  });
}

async function readTraceFile(
  job: NftJobLike | undefined,
  filePath: string,
  execPaths: string[],
  limitProbe: ReturnType<typeof createLimiter>,
): Promise<string | null> {
  if (SOURCE_FILE_RE.test(filePath)) {
    return defaultReadFile(job, filePath);
  }
  if (execPaths.some((p) => isSamePath(filePath, p))) {
    return "";
  }
  const stats = await (job?.stat
    ? job.stat(filePath)
    : fsp.stat(filePath).catch((error: any) => {
        if (error?.code === "ENOENT") {
          return null;
        }
        throw error;
      }));
  if (!stats || stats.isDirectory()) {
    return null;
  }
  if (!stats.isFile() || stats.size === 0) {
    return "";
  }
  return limitProbe(async () => {
    let fh: fsp.FileHandle | undefined;
    try {
      fh = await fsp.open(filePath, "r");
      const probeSize = Math.min(BINARY_PROBE_BYTES, stats.size);
      const head = Buffer.allocUnsafe(probeSize);
      const { bytesRead } = await fh.read(head, 0, probeSize, null);
      if (bytesRead === 0) {
        return "";
      }
      const slice = head.subarray(0, bytesRead);
      if (slice.includes(0)) {
        return "";
      }
      if (bytesRead >= stats.size) {
        return slice.toString("utf8");
      }
      const rest = await fh.readFile();
      return Buffer.concat([slice, rest]).toString("utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT" || error?.code === "EISDIR") {
        return null;
      }
      if (error?.code === "ENXIO" || error?.code === "EOPNOTSUPP") {
        return "";
      }
      throw error;
    } finally {
      await fh?.close();
    }
  });
}

async function isFile(file: string) {
  try {
    const stat = await fsp.stat(file);
    return stat.isFile();
  } catch (error) {
    if ((error as any)?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

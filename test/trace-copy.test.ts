import { expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { cp, rm } from "node:fs/promises";

// Windows without symlink privilege: every link falls back to a copy (#87).
vi.mock("../src/_utils.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/_utils.ts")>()),
  isWindows: true,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fsp = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fsp,
    symlink: () => Promise.reject(Object.assign(new Error("EPERM"), { code: "EPERM" })),
    // Write `nested-lib` versions last, so a package copied before its nested
    // links exist would resolve the wrong `nested-lib`.
    copyFile: async (src: string, dst: string) => {
      if (String(dst).includes("nested-lib@")) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return fsp.copyFile(src, dst);
    },
  };
});

const { traceNodeModules } = await import("../src/index.ts");

it("copies linked packages with their nested dependencies", async () => {
  const input = fileURLToPath(new URL("fixture/index.mjs", import.meta.url));
  const outDir = fileURLToPath(new URL("dist/trace-copy", import.meta.url));

  await rm(outDir, { recursive: true, force: true });
  await cp(input, `${outDir}/index.mjs`);

  await traceNodeModules([input], { outDir });

  const entry = await import(`${outDir}/index.mjs`);
  expect(entry.default).toMatchObject({
    depA: "@fixture/nitro-lib@1.0.0+@fixture/nested-lib@1.0.0",
    depB: "@fixture/nitro-lib@2.0.1+@fixture/nested-lib@2.0.1",
    depLib: "@fixture/nitro-lib@2.0.0+@fixture/nested-lib@2.0.0",
    subpathLib: "@fixture/nitro-lib@2.0.0",
  });
});

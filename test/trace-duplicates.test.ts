import { expect, it, vi } from "vitest";
import { traceNodeModules } from "../src/index.ts";
import { fileURLToPath } from "node:url";
import { cp, mkdir, rm } from "node:fs/promises";

const copied = vi.hoisted(() => [] as string[]);

vi.mock("node:fs/promises", async (importOriginal) => {
  const fsp = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fsp,
    copyFile: (src: string, dst: string, mode?: number) => {
      copied.push(dst);
      return fsp.copyFile(src, dst, mode);
    },
  };
});

// `@fixture/dup-shared@1.0.0` is installed under both `dup-a` and `dup-b`. Both
// copies map to the same `.nf3/@fixture/dup-shared@1.0.0` folder, so copying
// every traced file wrote each destination twice at once (EBUSY on Windows).
it("copies each file of a version installed at several paths once", async () => {
  const rootDir = fileURLToPath(new URL("fixture", import.meta.url));
  const input = fileURLToPath(new URL("fixture/dup-copies.mjs", import.meta.url));
  const outDir = fileURLToPath(new URL("dist/dup-copies", import.meta.url));

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(input, `${outDir}/dup-copies.mjs`);
  copied.length = 0;

  await traceNodeModules([input], { rootDir, outDir });

  const twice = copied.filter((dst, i) => copied.indexOf(dst) !== i);
  expect(twice).toEqual([]);

  // Both parents still resolve the shared 1.0.0 copy
  const app = await import(`${outDir}/dup-copies.mjs`);
  expect(app.default).toEqual([
    "@fixture/dup-a+@fixture/dup-shared@1.0.0",
    "@fixture/dup-b+@fixture/dup-shared@1.0.0",
    "@fixture/dup-shared@2.0.0",
  ]);
});

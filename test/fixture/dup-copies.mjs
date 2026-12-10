// `@fixture/dup-shared@1.0.0` is installed twice, under `dup-a` and `dup-b`
// (as a node-modules linker does), while v2.0.0 is hoisted at the top level.
// Both 1.0.0 copies land in the same `.nf3/@fixture/dup-shared@1.0.0` folder.
import a from "@fixture/dup-a";
import b from "@fixture/dup-b";
import shared from "@fixture/dup-shared";

export default [a, b, shared];

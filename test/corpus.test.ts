import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ExocompDiffRunner } from "./diff-harness.ts";

const CORPUS_DIR = resolve(import.meta.dirname, "corpus");
let runner: ExocompDiffRunner;

before(() => {
  runner = new ExocompDiffRunner(resolve("src/exocomp.verin"), { profile: "dev" });
});

after(() => {
  runner?.close();
});

test("Real-world TypeScript Corpus (100 standalone .ts files): 4-way parity (Safe WASM == Fast WASM == LLVM Native == Node.js V8)", async () => {
  const files = readdirSync(CORPUS_DIR)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  assert.ok(files.length >= 100, `Expected >= 100 .ts corpus files, found ${files.length}`);

  let passed = 0;
  for (const file of files) {
    const src = readFileSync(join(CORPUS_DIR, file), "utf8");
    await runner.assert4WayEqual(src, { label: `corpus/${file}`, fuel: 500_000 });
    passed += 1;
  }
  console.log(`[TS Corpus] ${passed}/${files.length} standalone .ts programs PASSED 4-way differential parity (Safe == Fast == Native == V8)`);
});

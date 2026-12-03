import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildExocompDist } from "../scripts/build-dist.ts";
import { createWasmRtMachine, llvmToolchain } from "./diff-harness.ts";

test("SPEC Section 13.1 Packaging: dist/exocomp.wasm, dist/libexocomp.a, dist/exocomp.h C11 FFI link & zero-syscall audit", () => {
  const outDir = mkdtempSync(join(tmpdir(), "exocomp-dist-test-"));
  try {
    // Use `dev` profile in unit test for fast CI verification (while `npm run build:dist` defaults to `fast`)
    const manifest = buildExocompDist(outDir, "dev");
    assert.equal(manifest.caps, "none");
    assert.ok(existsSync(join(outDir, "exocomp.wasm")));
    assert.ok(existsSync(join(outDir, "manifest.json")));

    // 1. Instantiate standalone dist/exocomp.wasm and evaluate TypeScript
    const wasmBytes = new Uint8Array(readFileSync(join(outDir, "exocomp.wasm")));
    const m = createWasmRtMachine(wasmBytes, {}, undefined, { fuelLimit: 50_000_000 });
    const wasmEnv = JSON.parse(
      String(m.view("evalJs", "const add = (a: number, b: number): number => a + b; return add(20, 22);", 100_000, 4 * 1024 * 1024)),
    );
    assert.equal(wasmEnv.status, "completed");
    assert.equal(wasmEnv.value, 42);

    // 2. Link standalone C11 host program against dist/libexocomp.a + dist/exocomp.h
    if (llvmToolchain.available) {
      assert.ok(existsSync(join(outDir, "libexocomp.a")));
      assert.ok(existsSync(join(outDir, "exocomp.h")));
      assert.equal((manifest.artifacts as any).staticLib.ambientSyscalls, 0);

      const cHost = join(outDir, "host.c");
      const bin = join(outDir, "host");
      writeFileSync(
        cHost,
        `#include "exocomp.h"
#include <stdio.h>
#include <string.h>
int main(void) {
  VerinMachine* m = exocomp_machine_new(50000000, 1);
  exocomp_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;
  const char* guest = "const mul = (a: number, b: number): number => a * b; return mul(6, 7);";
  VerinVal sarg = verin_str_lit(h, guest, (uint32_t)strlen(guest));
  VerinVal res = exocomp_view_evalJs(m, sarg, 100000.0, 4194304.0);
  VerinStr* rs = (VerinStr*)(uintptr_t)(res & VERIN_PTR_MASK);
  fwrite(rs->ptr, 1, rs->len, stdout);
  exocomp_machine_free(m);
  return 0;
}
`,
        "utf8",
      );
      execFileSync("clang", ["-O1", "-I", outDir, cHost, join(outDir, "libexocomp.a"), "-lm", "-o", bin], {
        stdio: "pipe",
      });
      const out = execFileSync(bin, { encoding: "utf8" }).trim();
      const env = JSON.parse(out);
      assert.equal(env.status, "completed");
      assert.equal(env.value, 42);

      // 3. Compile, link, and execute standalone C11 example `examples/embed.c`
      const embedBin = join(outDir, "embed");
      execFileSync("clang", ["-O1", "-I", outDir, resolve("examples/embed.c"), join(outDir, "libexocomp.a"), "-lm", "-o", embedBin], {
        stdio: "pipe",
      });
      const embedLines = execFileSync(embedBin, { encoding: "utf8" }).trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(embedLines[0].status, "completed");
      assert.equal(embedLines[0].value, 55);
      assert.equal(embedLines[1].status, "rejected");
      assert.equal(embedLines[1].kind, "ForbiddenConstruct");
      assert.equal(embedLines[2].status, "completed");
      assert.equal(embedLines[2].exported[0].name, "sq");

      console.log(
        `  [Dist Packaging] exocomp.wasm=${(manifest.artifacts.wasm.bytes / 1024).toFixed(0)}KB, libexocomp.a=${((manifest.artifacts as any).staticLib.bytes / 1024).toFixed(0)}KB, C11 FFI link=OK, ambientSyscalls=0`,
      );
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

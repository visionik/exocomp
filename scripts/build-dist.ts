#!/usr/bin/env node
/**
 * SPEC Section 13.1 Exocomp Release Packaging Script (`npm run build:dist`).
 *
 * Emits zero-capability standalone artifacts under `dist/` (or `--out-dir <dir>`):
 *   - exocomp.wasm   (Fast i64 standalone WebAssembly module, caps: none)
 *   - libexocomp.a   (Native C11 static library, symbol prefix `exocomp_`, caps: none)
 *   - exocomp.h      (C11 FFI header for embedding Exocomp in C/C++/Rust/Go/Zig)
 *   - manifest.json  (SHA-256 checksums, sizes, capability audit)
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const VERIN_LOCAL = process.env.VERIN_PATH ?? "/home/visionik/projects/statescript/dist/index.js";
const verin: any = await import(VERIN_LOCAL);
const { compile, buildNativeBinary, detectLlvmToolchain } = verin;

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SRC_DIR = join(ROOT, "src");
const ENTRY = join(SRC_DIR, "exocomp.verin");

const FORBIDDEN_SYSCALLS = new Set([
  "open", "open64", "openat", "popen", "system",
  "execve", "execvp", "execl", "fork", "vfork", "posix_spawn",
  "socket", "connect", "bind", "listen", "accept", "unlink",
]);
const FORBIDDEN_MODULE_SYSCALLS = new Set([...FORBIDDEN_SYSCALLS, "fopen"]);

function sha256File(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

export function buildExocompDist(outDir = join(ROOT, "dist"), profile: "dev" | "fast" | "release" = "release") {
  const t0 = performance.now();
  mkdirSync(outDir, { recursive: true });
  const src = readFileSync(ENTRY, "utf8");

  // 1. Standalone Fast i64 WebAssembly module (caps: none; Exocomp meters its own deterministic VM/JIT fuel)
  const fastCompiled = compile(src, { baseDir: SRC_DIR, mode: "fast", runtime: "wasm-rt", fuelMetering: "off" });
  const wasmPath = join(outDir, "exocomp.wasm");
  writeFileSync(wasmPath, fastCompiled.wasm);

  // 2. Native C11 static archive + header (`exocomp_` symbol prefix, allowCapabilities: [])
  const tc = detectLlvmToolchain();
  const libPath = join(outDir, "libexocomp.a");
  const hdrPath = join(outDir, "exocomp.h");
  let nativeBuilt = false;
  let forbiddenSyscallsFound: string[] = [];

  if (tc.available) {
    buildNativeBinary(fastCompiled.checked, {
      mode: "fast",
      fuelMetering: "off",
      kind: "static",
      outPath: libPath,
      headerOutPath: hdrPath,
      symbolPrefix: "exocomp_",
      profile,
      allowCapabilities: [],
    });
    // Bundle verin_rt.h alongside exocomp.h so `dist/` is 100% self-contained for C/C++/Rust/Go linkers!
    const rtHdrSrc = resolve(dirname(VERIN_LOCAL), "..", "runtime", "verin_rt.h");
    if (existsSync(rtHdrSrc)) {
      copyFileSync(rtHdrSrc, join(outDir, "verin_rt.h"));
    }
    nativeBuilt = true;

    // Audit undefined symbols in libexocomp.a (zero ambient OS syscalls overall; zero fopen in Exocomp module.o)
    const nmOut = execFileSync("nm", ["-u", libPath], { encoding: "utf8" });
    let curMember = "";
    for (const line of nmOut.split("\n")) {
      if (line.endsWith(":")) {
        curMember = line.slice(0, -1).trim();
        continue;
      }
      const m = line.match(/\bU\s+([A-Za-z0-9_]+)(?:@|$)/);
      if (!m) continue;
      const sym = m[1]!;
      const denySet = curMember.includes("module") ? FORBIDDEN_MODULE_SYSCALLS : FORBIDDEN_SYSCALLS;
      if (denySet.has(sym)) {
        forbiddenSyscallsFound.push(`${curMember}:${sym}`);
      }
    }
    if (forbiddenSyscallsFound.length > 0) {
      throw new Error(`Security audit failed: ambient OS syscalls found in libexocomp.a: ${forbiddenSyscallsFound.join(", ")}`);
    }
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  const manifest = {
    name: "exocomp",
    version: "0.1.0",
    caps: "none",
    profile,
    elapsedMs,
    artifacts: {
      wasm: {
        file: "exocomp.wasm",
        bytes: statSync(wasmPath).size,
        sha256: sha256File(wasmPath),
      },
      ...(nativeBuilt
        ? {
            staticLib: {
              file: "libexocomp.a",
              bytes: statSync(libPath).size,
              sha256: sha256File(libPath),
              ambientSyscalls: 0,
            },
            header: {
              file: "exocomp.h",
              bytes: statSync(hdrPath).size,
              sha256: sha256File(hdrPath),
            },
          }
        : {}),
    },
  };
  const manifestPath = join(outDir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out-dir");
  const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]!) : join(ROOT, "dist");
  const profIdx = args.indexOf("--profile");
  const profile = (profIdx >= 0 && args[profIdx + 1] ? args[profIdx + 1] : "release") as "dev" | "fast" | "release";
  const manifest = buildExocompDist(outDir, profile);
  console.log(JSON.stringify(manifest, null, 2));
}

# Exocomp TPDE-LLVM In-Memory Native JIT (`native/tpde-jit`)

Optional host-side native JIT backend that consumes the **exact same LLVM IR (`.ll`)** emitted by Exocomp's Phase 5 AOT compiler (`src/aot/llvm_aot.verin`) and compiles + executes it in-process in **~0.06–0.25 ms** using [TPDE-LLVM](https://github.com/tpde2/tpde).

Core Exocomp (`libexocomp.a`, `exocomp.wasm`) stays 100% `caps: none` (`ambientSyscalls = 0`). TPDE is strictly an opt-in host-side accelerator.

## Supported Platforms
- **Linux x86-64 (`x86_64-unknown-linux-gnu`)** — upstream TPDE `ElfMapper` (`mmap` RW → RX).
- **Native macOS Apple Silicon (`arm64-apple-darwin`)** — minimal in-memory patch (`tpde-darwin-arm64.patch`) on TPDE's `ElfMapper` + `CompilerA64`:
  - Reserves Apple platform register `x18` (`AsmReg::R18`).
  - Accepts `triple.isOSDarwin()` in `LLVMCompilerArm64`.
  - Uses `mmap(..., PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS | MAP_JIT, -1, 0)` with `pthread_jit_write_protect_np(0/1)` around code emission, relocation patching, and 16-byte AArch64 PLT veneer emission (`ldr x16, pc+8; br x16; .quad addr`), followed by `sys_icache_invalidate`.
  - No Mach-O object emission or system linker required.

## Security & Safety Hardening
- **Zero `dlsym` exposure:** Symbol resolution uses a strict 20-entry allowlist (`exp`, `exp2`, `log`, `log2`, `log10`, `sin`, `cos`, `tan`, `tanh`, `atan2`, `pow`, `floor`, `ceil`, `trunc`, `round`, `fmod`, `memset`, `memcpy`, `exo_tpde_fmin_ieee`, `exo_tpde_fmax_ieee`). Any external call outside this allowlist fails at compile time.
- **Bounded scratch arena (`--max-mem`, default 8 MiB):** Stack array `alloca [N x T]` larger than 4 KiB are automatically lowered into a bounded, 16-byte-aligned scratch buffer (preventing macOS Apple Silicon's 16 KiB `___chkstk_darwin` guard-page SIGSEGV and enforcing memory limits).
- **IEEE-754-2019 exact min/max:** `@llvm.minimum.f64` / `@llvm.maximum.f64` are lowered to exact IEEE-754-2019 helpers (preserving NaN propagation and `-0.0` / `+0.0` ordering).

## Build

Requires LLVM 22 development headers (`llvm-22-dev` on Ubuntu/Debian or `brew install llvm@22` on macOS) and Python 3.10+.

```bash
npm run build:tpde
```

This clones `.cache/tpde`, applies `tpde-darwin-arm64.patch`, builds `tpde-encodegen`, and links `native/tpde-jit/build/exocomp-tpde-jit` (~6.8 MB, no CMake required).

## Usage

Via the Exocomp CLI:
```bash
node bin/exocomp.ts aot -e 'function fib(n: number): number { return n <= 1 ? n : fib(n - 1) + fib(n - 2); } return fib(26);' --target tpde --bench
```

Direct persistent `--stdio` session (sub-millisecond per-module JIT):
```
RUN <entry> <iters> <warmup> <mem2reg:0|1> <irByteLen>\n<llvm-ir-bytes>
QUIT
```

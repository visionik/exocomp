# Exocomp

> A safer, native-TypeScript JavaScript runtime built for AI Agent **Code Mode**, written in [Verin](https://github.com/visionik/verin), with a clear path to fast AOT compilation.

Named after the small autonomous repair drones in *Star Trek: The Next Generation* that synthesize the exact custom tool they need inside sealed conduits, **Exocomp** lets AI agents synthesize and run small TypeScript programs safely inside a hardened, sub-millisecond, zero-`eval()` sandbox.

## TL;DR

- **Safer QuickJS + Native TypeScript:** Runs modern ES2023+ and TypeScript directly with zero `tsc` or `esbuild` step, zero `eval()` / `new Function()` / `with`, zero JIT/RWX memory, frozen shared ROM intrinsics, and linear-time ReDoS-proof RegExp.
- **Built in Verin (Triple-Target Output):** Written in Verin `unit`s with `u32` arena slab handles (zero raw C pointers), compiling from one codebase to **LLVM Native** (`.so`/`.a`/CLI + C header), **Fast i64 WASM**, and **Safe WASM**.
- **Built for Code Mode:** First-class `async`/`await` state-machine suspension, `Promise.all` parallel host tool batching, static pre-execution tool/capability manifest auditing, deterministic fuel + memory caps, and serializable isolate snapshots mid-`await`.
- **Bytecode Today, Fast AOT Tomorrow:** One unified 3-address Register IR + preserved TypeScript Type Sidecar powers both the Tier 0 Register Bytecode VM and the future Tier 1 AOT (LLVM IR / WASM) compiler.

## Architecture at a Glance

```mermaid
flowchart TD
    SRC["JS / TS Source (Strict Mode, No eval)"] --> PARSE["Unified JS/TS Parser + Static Scope Resolver"]
    PARSE --> DESUGAR["TS Lowering (enums, param props, async -> state machines)"]
    PARSE --> TYPES["TS Type Sidecar (Preserved Annotations)"]
    DESUGAR --> IR["3-Address Register IR + Static Tool Manifest"]
    IR --> VERIFY["Static Bytecode Verifier (opcodes, regs, jumps, caps)"]
    VERIFY --> VM["Tier 0: Register Bytecode VM (W^X, u32 Arena, Fuel, Proxy)"]
    IR --> AOT["Tier 1 (Phase 5): TS-Guided AOT Backend (LLVM IR / WASM)"]
    TYPES --> AOT
    VM --> HOST["Code Mode Host Bridge (Typed Tools + Suspend/Resume)"]
    AOT --> HOST
```

## Documentation

- [AGENTS.md](AGENTS.md): Builder agent handoff guide (Verin 5 Laws, strict TP7 `unit` template, VM perf idioms, 4-way differential harness contract, and Phase 1 starting order).
- [docs/PLAN.md](docs/PLAN.md): Full engineering plan (TL;DR, What, Why, How, Verin implementation strategy, and proposed Phases 0 through 5 with diagrams).
- [docs/SPEC.md](docs/SPEC.md): Full RFC-2119 technical specification (`MUST`, `MUST NOT`, `SHOULD`, `MAY`) covering language profile, `JSVal` NaN-boxing, `u32` arena slabs, Shapes, `Proxy`, Register Bytecode ISA (`0x00..0x39`), Bytecode Verifier, Code Mode async suspension & snapshot wire format, Host C/WASM ABI, security invariants, and AOT contract.

## Status

Design and specification complete (Phase 0). Implementation begins with Phase 1 (Core JS/TS Lexer, Parser, Static Scope Resolver, Register Bytecode VM, and differential testing against Node.js).

# Exocomp Builder Agent Guide

Welcome! You are implementing **Exocomp** from [docs/PLAN.md](docs/PLAN.md) and the normative RFC-2119 specification in [docs/SPEC.md](docs/SPEC.md).

## 1. Required Reading Order
1. [README.md](README.md) (overview)
2. [docs/PLAN.md](docs/PLAN.md) (architecture, rationale, repo layout, Phases 0 through 5)
3. [docs/SPEC.md](docs/SPEC.md) (normative RFC-2119 spec: language profile, `JSVal` layout, `u32` arena slabs, `Proxy`, Bytecode ISA `0x00..0x39`, Verifier rules, Async Host ABI, Snapshot wire format, and AOT contract)

## 2. Verin Toolchain & Syntax Rules

Exocomp is written in **Verin** (`verin-lang` >= `0.8.0` + `main` commits `7d5caac..ad88bff` from `https://github.com/visionik/verin`).
- Check your Verin compiler: `npx verin --version` (or point to the local checkout of `visionik/verin` if available so you have Light-OOP TP7 `unit`/`interface`/`impl`, automatic `br_table`/`switch i32` on `match`, and `f64.toBits`/`fromBits`/`bitsLo`/`bitsHi`/`fromHalves`).
- **Verin's 5 Laws (strictly enforced by the parser):**
  1. Types use `:`, never whitespace (`x: int`, `fn foo(a: int): int`).
  2. `->` is for statechart transitions only (`=>` is for `match` arms).
  3. No `let` / `const` for local variables (`x = 1`, `x: int = 1`; `const` is module-level only; `var` is durable statechart state or mutable params `var self`).
  4. `camelCase` identifiers (no `snake_case` in user code except `ALL_CAPS` constants).
  5. Zero angle brackets (`<T>` is forbidden; use `u8[]`, `i64[]`, `soa Struct[]`).

### Strict TP7 `unit` Module Template (Use for Every File in `src/`)
Every library module in `src/*.verin` MUST use Verin's strict `unit` + `interface { ... }` + `impl { ... }` structure. Inside `impl { ... }`, public functions and struct methods can omit `pure`, `(params)`, and `: returnType` to avoid repetition:

```verin
/// 64-bit NaN-boxed JSVal helpers over u32 arena handles.
unit val

interface {
  const TAG_PRIM: int = 65528 // 0xfff8
  const ROM_BIT: int = 2147483648 // 0x80000000

  /// Pack a signed 32-bit small integer into a NaN-boxed JSVal.
  pure fn mkSmi(n: int): i64
  /// Extract low 32-bit arena handle from a heap JSVal.
  pure fn getHandle(v: i64): int
}

impl {
  fn mkSmi {
    // Inherits `pure`, `(n: int)`, and `: i64` from interface!
    return ...
  }
  fn getHandle {
    return ...
  }
}
```

## 3. Verin Performance Idioms to Use From Day 1
- **VM Dispatch Loop (`src/vm.verin`):** Match directly on `op = word.and(255)` with integer/enum literals `match op { 0 => ... 1 => ... }`. Verin automatically compiles this to an O(1) WASM `br_table` (both Fast & Safe WASM) and native `i64` -> `switch i32` (LLVM, zero float conversion).
- **Lexer (`src/lexer.verin`):** Convert source string to a zero-copy read-only byte view via `b = bytes(src)` and dispatch bytes with compact `match b[i] { 48..=57 => ... 65..=90 | 97..=122 => ... }` (auto-lowers to `br_table` / `switch i32`!).
- **NaN-Boxing (`src/val.verin`):** Use `f64.toBits(x)` / `f64.fromBits(u)` on Fast WASM + LLVM Native, and `f64.bitsLo(x)` / `f64.bitsHi(x)` / `f64.fromHalves(lo, hi)` whenever 3-engine Safe WASM bit-exactness is needed.
- **No Raw Pointers:** Store all AST nodes, IR instructions, objects, strings, shapes, closures, and proxies in flat typed arrays (`u8[]`, `u32[]`, `i64[]`, `f64[]`) indexed by `u32` handles.
- **Reuse Verin Stdlib:** Use Verin's built-in `std/json`, `std/bytes`, `std/crypto`, `std/collections`, and `std/encoding` instead of reimplementing JSON, SHA-256, or byte search.

## 4. Mandatory 4-Way Differential Testing Contract
From the very first Phase 1 test onward, build `test/diff-harness.ts` so every test program is executed and asserted identical across all 4 engines:
1. Exocomp compiled with Verin **Safe WASM** (`--mode safe`)
2. Exocomp compiled with Verin **Fast i64 WASM** (`--mode fast --runtime wasm-rt`)
3. Exocomp compiled with Verin **LLVM Native** (`--target llvm --mode fast --allow-cap ""`)
4. Reference **Node.js (V8)** oracle (`node` running the exact same JS/TS input!)

## 5. Non-Negotiable Security Invariants
- **MUST REJECT** `eval`, `new Function`, `with`, sloppy mode, and `__proto__` mutation at compile time (SPEC Section 2.4).
- **MUST VERIFY** all bytecode before execution (SPEC Section 4.3).
- **MUST FREEZE** ROM intrinsics (`bit 31 == 1` handles are immutable; writes throw `TypeError`).
- **MUST DEBIT FUEL** on every backward jump, function call, `Proxy` trap, regex step, and allocation.
- **MUST BUILD** cleanly under Verin `--allow-cap ""` (default-deny: zero ambient OS syscalls) and pass ASAN/UBSAN on Native builds.

## 6. Recommended Phase 1 Execution Order
1. Set up `test/diff-harness.ts` (runs a tiny Verin module on Safe WASM, Fast WASM, LLVM Native, and compares output against Node.js).
2. Implement `src/val.verin` (NaN-boxed `JSVal` + `Smi` + primitives + `u32` ROM/Isolate handles) + unit tests.
3. Implement `src/arena.verin` & `src/shape.verin` (bounded typed slabs, UTF-8 string interner, Shape transition tree, `SHAPE_PROXY = 0`, 1-slot IC, mark-sweep GC + `maxMemoryBytes`).
4. Implement `src/lexer.verin`, `src/parser.verin`, `src/scope.verin` (strict ES2023+ & TS parsing into DOD AST slabs + Type Sidecar; reject `eval`/`new Function`/`with`; static upvalues).
5. Implement `src/ir.verin`, `src/bytecode.verin`, `src/vm.verin` (3-address Register IR, ISA `0x00..0x39`, Bytecode Verifier, `br_table` VM with closures, exceptions, fuel, and stack-depth limits).
6. Run 100+ 4-way differential tests + ASAN/UBSAN audit before advancing to Phase 2 (`Proxy`, frozen ROM stdlib, NFA `RegExp`, and Phase 3 Code Mode `async`/`await` + snapshots).

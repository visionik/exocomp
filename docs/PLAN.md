# Exocomp Engineering Plan

## 1. TL;DR

**Exocomp** is a tiny, memory-safe, zero-`eval()` JavaScript and TypeScript runtime built specifically for **AI Agent Code Mode** (agents writing small TypeScript scripts to orchestrate host tools, transform data, and run parallel async workflows inside a hardened sandbox), written in **Verin**, with a shared mid-end IR designed to plug in a **fast TS-guided AOT compiler** later without rewriting the engine.

- **Today (Tier 0):** Sub-millisecond cold start (`< 100 us`), `< 100 KB` per-isolate RAM via frozen shared ROM intrinsics, native TypeScript execution (no `tsc`/`esbuild`), `Proxy`/`Reflect`, linear-time NFA RegExp, deterministic fuel + memory caps, static pre-execution tool auditing, and serializable `async`/`await` suspension.
- **Tomorrow (Tier 1):** The exact same 3-address Register IR + preserved TS Type Sidecar lowers typed TypeScript hot paths straight to **LLVM IR** or **WASM** with unboxed `f64`/`i32`, hoisted `TypedArray` pointers, and sound fallback to the VM on dynamic values or `Proxy` objects.
- **Written in Verin:** Single codebase compiles to **LLVM Native** (`.so`/`.a`/CLI + C header), **Fast i64 WASM**, and **Safe WASM**, using Verin's `u32`-indexed typed arrays (zero raw C pointers), `br_table` VM dispatch, `f64.toBits`/`fromBits` NaN-boxing, struct `invariant`s, and pure-Verin SIMD stdlib (`std/json`, `std/bytes`, `std/crypto`, plus upcoming `std/regex`).

---

## 2. What

### 2.1 What Exocomp Is
Exocomp is an embeddable JS/TS execution engine combining:
1. **A unified JS + TypeScript frontend** (strict mode only, zero `eval()`, zero `new Function()`, zero `with`).
2. **A static Bytecode Verifier & Tool Manifest Extractor** that validates bytecode integrity and extracts every host tool reference before executing a single instruction.
3. **A hardened Register Bytecode VM** backed by `u32` arena slab handles, 64-bit NaN-boxed `JSVal`, Hidden Class Shapes, 1-slot Inline Caches, zero-overhead `Proxy`, and frozen shared ROM intrinsics.
4. **A Code Mode Async Host Bridge** that compiles `async`/`await` to flat heap state machines so scripts can yield single or `Promise.all` parallel batches of host tool calls, and even checkpoint/serialize paused isolates to disk or SQLite mid-`await`.
5. **A future TS-Guided AOT Backend** emitting native LLVM IR or WASM binary modules directly from the shared Register IR + TS Type Sidecar.

### 2.2 What Works 100% (No `eval()` Needed)
- **All AI Agent Code Mode scripts:** `async`/`await`, `Promise.all` parallel tool calls, `JSON`, `Map`/`Set`, `RegExp`, `Uint8Array`/`ArrayBuffer`/`DataView`, `URL`, `Math`, `Date` (via injected virtual or host clock), TypeScript (`type`, `interface`, `enum`, `class`, generics, `as`, `readonly`, `private`, parameter properties), closures, destructuring, optional chaining (`?.`), nullish coalescing (`??`), template literals, `Proxy`/`Reflect`, `try`/`catch`/`finally`, `for..of`, and functional transforms (`map`/`filter`/`reduce`).
- **Modern CSP-clean TS/JS libraries:** `zod`, `valibot`, `date-fns`, `dayjs`, `remeda`, `radash`, `lodash-es` (everything except `_.template`), `marked`, `js-yaml`, `papaparse`, `semver`, `nanoid`, `ulid`, `hono`, `itty-router`, `immer`, and WebCrypto-backed libraries like `jose`.

### 2.3 What Is Intentionally Excluded
Almost the exact same set already banned by **Cloudflare Workers**, **strict browser CSP (no `unsafe-eval`)**, and **Hardened JS (SES)**:
- Runtime string-to-code execution: `eval()`, `new Function()`, dynamic `import()` from arbitrary untrusted strings, `ajv` runtime JIT mode (precompiled standalone validators work), `ejs`/`pug`/`handlebars.compile()` (precompiled templates work), `lodash.template()`.
- Sloppy-mode legacy features: `with (obj)`, `arguments.callee`, non-strict implicit globals.
- Prototype mutation on built-ins: mutating `Object.prototype`, `Array.prototype`, `Function.prototype`, or `Promise.prototype` (frozen ROM intrinsics make prototype pollution structurally impossible).

---

## 3. Why

### 3.1 Why Existing Runtimes Fall Short for Code Mode

| Runtime | Cold Start | Per-Isolate RAM | Native TS | Zero JIT/RWX | Deterministic Fuel | ReDoS-Proof RegExp | Suspend & Snapshot mid-`await` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Docker / microVM** | 100ms - 1s | 30+ MB | External | Yes | No (wall clock) | No | Heavy (VM snapshot) |
| **V8 Isolate (workerd)** | ~1 - 5 ms | 2 - 5 MB | External | No (JIT) | No (wall clock) | No | No |
| **QuickJS / quickjs-ng** | < 1 ms | ~300 KB | No | Yes | Partial (interrupts) | No (backtracking) | No |
| **Exocomp (in Verin)** | **< 100 us** | **< 100 KB** | **Yes** | **Yes** | **Yes (exact)** | **Yes (NFA)** | **Yes (u32 slab)** |

### 3.2 Why Write Exocomp (and Its Core Stdlib) in Verin
1. **Zero C Memory-Safety CVEs:** QuickJS's core risk is manual C pointer management across a dynamic heap. Writing Exocomp in Verin using `u32` slab handles (`i64[]`, `u8[]`, `u32[]`, `f64[]`) means zero raw pointers, zero use-after-free, and bounds-checked `i64` indexing everywhere.
2. **Triple-Target Output From One Codebase:** Verin compiles the exact same `.verin` `unit` files into:
   - **LLVM Native** (`.so`, `.a`, CLI, and C header for embedding in Go, Rust, Python, Node)
   - **Fast i64 WASM** (embeddable directly in browsers, Node, and Cloudflare Workers)
   - **Safe WASM** (full runtime `invariant` checking + `verifyWasm` structural audit)
3. **Verin Compiler Primitives Already Built for VM Speed:**
   - Automatic O(1) **`br_table`** (Fast + Safe WASM) and native `i64` **`switch i32`** (LLVM) for the VM opcode dispatch loop (`match op { ... }`).
   - 1-instruction **`f64.toBits` / `f64.fromBits`** (plus lossless 3-engine `f64.bitsLo`/`bitsHi`/`fromHalves`) for 64-bit NaN-boxing.
   - Hoisted typed-buffer `(dp, len)` + overflow-free `i64` bounds checks + LLVM AVX2 auto-vectorization for tight array/string/TypedArray loops.
   - Strict TP7 **`unit` / `interface { ... }` / `impl { ... }`** encapsulation + `struct` methods + `readonly`/`private` visibility + `invariant`s.
4. **Pure-Verin SIMD Stdlib Reuse:** Exocomp reuses Verin's already-verified pure-`.verin` `std/json` (RFC 8259 SIMD), `std/bytes` (SIMD search/copy/mask), `std/crypto` (SHA-256, HMAC, AES-256-GCM), `std/encoding`, and upcoming pure-`.verin` linear-time NFA `std/regex`.
5. **Honest Verifiability Scope:**
   - **What IS verifiable:** VM safety invariants (stack/frame/PC/slab bounds via Verin `invariant`s + Z3/Lean 4/TLA+), zero ambient OS capabilities (`--allow-cap` default-deny + `verifyWasm`/`nm -u`), static bytecode verification before execution, deterministic termination via fuel + NFA regex, and static pre-execution tool manifest auditing of guest TS scripts.
   - **What is NOT formally verifiable:** Arbitrary dynamic guest JavaScript program correctness.

---

## 4. How

### 4.1 Compilation & Execution Pipeline

```mermaid
flowchart LR
    subgraph Frontend ["Frontend (Verin units)"]
        LEX["Lexer (zero-copy bytes view)"] --> PARSE["Unified JS/TS Parser"]
        PARSE --> SCOPE["Static Scope + Upvalue Resolver"]
        SCOPE --> DESUGAR["TS + async/await State-Machine Lowering"]
        PARSE --> SIDECAR["TS Type Sidecar"]
    end

    subgraph MidEnd ["Shared Mid-End"]
        DESUGAR --> IR["3-Address Register IR"]
        IR --> AUDIT["Static Tool / Capability Manifest"]
        IR --> BC["Register Bytecode Emitter"]
        BC --> VER["Bytecode Verifier"]
    end

    subgraph Backends ["Dual Execution Backends"]
        VER --> VM["Tier 0: Register Bytecode VM (br_table / switch i32)"]
        IR --> AOT["Tier 1 (Phase 5): TS-Guided AOT (LLVM IR / WASM)"]
        SIDECAR --> AOT
    end
```

### 4.2 Memory Layout: `u32` Arena Handles + 64-Bit NaN-Boxing + Frozen ROM

Instead of raw 48-bit C pointers inside NaN-boxed `JSVal`, Exocomp packs **typed 32-bit arena slab indices** into quiet-NaN payloads (`f64.toBits` / `f64.fromBits`). Bit 31 of the `u32` handle selects the **immutable shared ROM heap** vs. the **per-isolate mutable arena**.

```mermaid
flowchart TD
    VAL["64-bit NaN-Boxed JSVal (i64)"] --> NUM["IEEE-754 f64 (any non-boxed bit pattern)"]
    VAL --> IMM["Immediate Tags: undefined, null, false, true, i32 Smi"]
    VAL --> REF["Heap Handle Tag + u32 Index"]
    REF --> BIT31{"Bit 31 == 1 ?"}
    BIT31 -->|Yes| ROM["Shared Read-Only ROM Slabs (Object.prototype, Array.prototype, JSON, Math, ...)"]
    BIT31 -->|No| ISO["Per-Isolate Bounded Arena Slabs (objects[], slots[], arrays[], strings[], closures[], proxies[])"]
    ISO --> SNAP["O(1) Snapshot / Serialize (flat typed-array copy, zero pointer swizzling)"]
```

Key consequences:
- **Zero prototype pollution:** Built-in prototypes live in the immutable ROM slab; writes targeting ROM handles throw `TypeError` in strict mode.
- **Zero-overhead `Proxy`:** Normal objects hold `shapeId > 0` and use a 1-slot Inline Cache (`if obj.shape == cachedShape { return slots[offset] }`). `Proxy` objects carry reserved `shapeId = 0` (`SHAPE_PROXY`) pointing into `proxies[]`, so normal property lookups pay zero extra instructions.
- **Simple, rock-solid GC:** Bounded per-isolate slab pools with a clean nursery + mark-sweep collector using Verin `bitset` mark tables; explicit VM root stack eliminates dangling-root bugs.

### 4.3 Code Mode Async Tool Suspension & Snapshots

Because `async`/`await` and generators lower to **flat heap state machines** (zero C/Verin call-stack frames held across `await`), an isolate suspends cleanly and can even be persisted mid-`await`:

```mermaid
sequenceDiagram
    participant Host as Host / Agent Runner
    participant Audit as Bytecode Verifier & Tool Audit
    participant VM as Exocomp VM Isolate
    participant Store as Snapshot Store (Optional)

    Host->>Audit: submit(tsSource, capabilityPolicy)
    Audit-->>Host: OK + Static Tool Manifest [tools.search, tools.db.query]
    Host->>VM: spawn(bytecode, fuelLimit, memCap)
    VM->>VM: run until await Promise.all([tools.search(q1), tools.db.query(q2)])
    VM-->>Host: YIELD { kind: "tool_calls", batch: [call1, call2] }
    opt Long-Running / Human Approval
        Host->>VM: snapshot()
        VM-->>Store: flat u32-slab bytes + async frame PCs
        Host->>VM: destroy()
    end
    Host->>Host: execute tool batch in parallel
    opt Restore From Snapshot
        Store-->>VM: restore(snapshotBytes)
    end
    Host->>VM: resume(results: [res1, res2])
    VM->>VM: complete remaining TS logic
    VM-->>Host: DONE { value: structuredJson, fuelUsed, memPeak }
```

### 4.4 Isolate Lifecycle Statechart (Direct Fit for Verin!)

```mermaid
stateDiagram-v2
    [*] --> Compiling
    Compiling --> Rejected: Syntax / Forbidden eval / Policy Violation
    Compiling --> Verified: Bytecode + Tool Manifest Valid
    Verified --> Running: start(fuel, memCap)
    Running --> Suspended: await Host Tool(s)
    Suspended --> Checkpointed: snapshot()
    Checkpointed --> Suspended: restore()
    Suspended --> Running: resume(toolResults)
    Running --> Completed: return value
    Running --> Faulted: Uncaught Exception / OutOfFuel / OutOfMemory
    Completed --> [*]
    Faulted --> [*]
    Rejected --> [*]
```

### 4.5 Standard Library Split (Fast Native Core + Thin ROM TS Glue)
- **Written in pure Verin `unit`s (compiled to LLVM `-O3` / SIMD / Fast WASM):**
  - `JSON.parse` / `JSON.stringify` (wrapping Verin `std/json`)
  - `Map` / `Set` (open-addressed hash tables over `i64[]` / `u32[]`)
  - `String` core operations over flat UTF-8 `u8[]` string arena + intern table
  - `TypedArray` / `ArrayBuffer` / `DataView` / `TextEncoder` / `TextDecoder` / `URL` / `Math` / `crypto`
  - Linear-time Thompson NFA `RegExp` (reusing / contributing `packages/std/regex.verin` to Verin!)
  - `Object.keys` / `values` / `entries` / `assign` / `freeze` / `create`
- **Tiny (~200 LOC) Frozen-ROM TypeScript wrappers:**
  - Callback-heavy higher-order methods (`Array.prototype.map`, `filter`, `reduce`, `flatMap`, `sort`, `find`, `some`, `every`, and `Promise.all` / `Promise.race` / `Promise.allSettled`) compile into the ROM bytecode snapshot so guest JS callbacks, exceptions, and `await` re-entrancy execute natively inside the VM loop with zero host-stack recursion.

### 4.6 Proposed Repository Layout (`src/` in Verin TP7 `unit`s)

```text
exocomp/
  README.md
  docs/
    PLAN.md
    SPEC.md
  src/
    val.verin           # 64-bit NaN-boxed JSVal + u32 ROM/arena handle helpers
    arena.verin         # Bounded per-isolate slabs, string interner, GC mark/sweep
    shape.verin         # Hidden Class transition tree, 1-slot IC, Proxy slab
    lexer.verin         # Zero-copy bytes(src) JS/TS lexer (br_table dispatch)
    parser.verin        # Unified ES2023+ / TypeScript parser -> DOD AST slabs + Type Sidecar
    scope.verin         # Closed static lexical scope & upvalue resolver (rejects eval/with)
    lower.verin         # TS enum/param-prop lowering + async/await state-machine lowering
    ir.verin            # 3-address Register IR + static tool/capability manifest extractor
    bytecode.verin      # Fixed-width 32-bit register bytecode emitter + Bytecode Verifier
    vm.verin            # Tier 0 Register VM (match op -> br_table/switch, fuel, Proxy traps)
    host_bridge.verin   # Verin statechart wrapping VM lifecycle, tool batching, snapshot/resume
    stdlib/
      rom.verin         # Frozen shared ROM intrinsics builder
      json.verin        # JSON.parse / JSON.stringify over Verin std/json
      collections.verin # Map / Set open-addressed hash tables
      string.verin      # String.prototype kernels over flat UTF-8 arena
      typed_array.verin # ArrayBuffer / Uint8Array / Float64Array / DataView
      regex.verin       # Linear-time Thompson NFA RegExp engine
      url.verin         # WHATWG URL / URLSearchParams
    aot/                # Phase 5: TS-Guided AOT backend (LLVM IR + direct WASM emitter)
      guard.verin       # Entry boundary type & shape guard synthesis
      wasm_aot.verin    # Direct Register IR -> WASM binary emitter
      llvm_aot.verin    # Register IR -> LLVM .ll text emitter
  rom/
    builtins.ts         # Thin frozen-ROM TS wrappers (Array.map/filter/reduce, Promise.all)
  test/
    diff-harness.ts     # Differential test runner: Exocomp (Safe/Fast/Native) == Node.js (V8)
    test262-subset/     # Curated Test262 strict-mode & TS conformance suites
```

---

## 5. Proposed Implementation Phases

### Phase 0: Architecture, Spec & Verin Prerequisite Polish (Current)
- **Deliverables:** `README.md`, `docs/PLAN.md`, RFC-2119 `docs/SPEC.md`, differential test harness skeleton (`Exocomp == Node.js`).
- **Verin prerequisites:**
  - Already landed on Verin `main`: Light-OOP TP7 `unit`/`interface`/`impl` (`004ade2`), automatic `br_table` / native `i64` `switch i32` (`ad88bff`), and `f64.toBits`/`fromBits`/`bitsLo`/`bitsHi`/`fromHalves` (`ad88bff`).
  - Optional Verin stdlib additions that benefit both repos: pure-`.verin` linear-time NFA `packages/std/regex.verin` (retiring `<regex.h>` from `verin_rt.c`).
- **Exit gate:** Spec reviewed and frozen for Phase 1.

### Phase 1: Core JS/TS Frontend + Register Bytecode VM (MVP Execution)
- **Scope:**
  - `val.verin`, `arena.verin`, `shape.verin`: 64-bit NaN-boxed `JSVal`, `u32` slabs, Shapes + 1-slot ICs, mark-sweep GC with hard memory cap.
  - `lexer.verin`, `parser.verin`, `scope.verin`: Strict ES2023 expressions/statements + erasable TS type annotations (stored in Type Sidecar) + non-erasable TS `enum` & parameter-property lowering. Hard rejection of `eval`, `new Function`, `with`.
  - `ir.verin`, `bytecode.verin`, `vm.verin`: 3-address Register IR, fixed-width bytecode emitter, mandatory Bytecode Verifier, and `br_table`/`switch`-dispatched VM with closures, upvalues, `try`/`catch`/`finally`, fuel metering, and stack-depth limits.
- **Exit gate:** 100+ differential tests passing `Exocomp (Safe WASM == Fast WASM == LLVM Native) == Node.js (V8)`, plus ASAN/UBSAN clean on Native build.

### Phase 2: Modern JS/TS Essentials, `Proxy`, & Frozen ROM Stdlib
- **Scope:**
  - Frozen shared ROM intrinsics (`bit 31 == 1` handles) with `< 100 us` isolate boot and strict immutability.
  - `class` / inheritance / `super`, destructuring, spread/rest, optional chaining (`?.`), nullish coalescing (`??`), template literals, symbols, iterators (`for..of`).
  - Full `Proxy` & `Reflect` traps (`get`, `set`, `has`, `deleteProperty`, `ownKeys`, `apply`, `construct`, `Proxy.revocable`) using `SHAPE_PROXY` with zero overhead on non-proxies.
  - Verin-native stdlib (`JSON`, `Map`, `Set`, `String`, `Math`, `Object`, `TypedArray`/`ArrayBuffer`, `TextEncoder`/`TextDecoder`, `URL`, linear-time NFA `RegExp`) + frozen-ROM TS callback wrappers (`Array.prototype.map`/`filter`/`reduce`/`sort`).
- **Exit gate:** Passes targeted `Test262` language + built-ins subset and runs real CSP-clean TS libraries (`zod`, `marked`, `semver`, `immer`) with differential parity against Node.js.

### Phase 3: Code Mode Host Bridge, `async`/`await`, & Suspend/Snapshot
- **Scope:**
  - `lower.verin`: Flat heap state-machine lowering for `async`/`await` and `function*` generators.
  - `Promise` microtask queue + `Promise.all` / `Promise.race` / `Promise.allSettled`.
  - `host_bridge.verin`: Verin statechart managing `Running <-> Suspended <-> Checkpointed`, parallel host tool-call batching, typed JSON Schema / MCP argument validation, static pre-execution Tool Manifest extraction, and zero-pointer-swizzle `u32`-slab isolate snapshot/restore.
  - Packaging: Embeddable C library (`libexocomp.a` + `exocomp.h`), standalone CLI (`exocomp run`), and embeddable WASM package (`exocomp.wasm` + thin JS/TS host wrapper).
- **Exit gate:** End-to-end Code Mode benchmark (cold start `< 100 us`, parallel `Promise.all` MCP tool batching, mid-`await` serialize -> destroy -> restore -> resume roundtrip) + fuzzing & Verin `--allow-cap` / `verifyWasm` / `nm -u` security audit.

### Phase 4: Hardening, Performance Tuning, & Ecosystem Parity
- **Scope:**
  - Polymorphic Inline Caches (2-4 shape slots), superinstructions for hot bytecode pairs (`GET_LOCAL_ADD`, `GET_PROP_CALL`), nursery bump allocator + incremental mark-sweep.
  - Differential fuzzer (random JS/TS ASTs compared against V8) + continuous ASAN/UBSAN/LSan CI.
  - Expanded `Test262` coverage and real-world agent benchmark suite.
- **Exit gate:** Matches or beats QuickJS on standard JS benchmarks while maintaining strict memory/fuel/ReDoS guarantees.

### Phase 5: Fast TS-Guided AOT Compiler (Tier 1 Backend)
- **Scope:**
  - `aot/guard.verin`: Synthesize cheap entry-boundary type and shape guards at untyped JS -> typed TS call boundaries.
  - `aot/wasm_aot.verin` & `aot/llvm_aot.verin`: Compile guarded typed functions directly from the shared 3-address Register IR + TS Type Sidecar to **WASM binary** (in-process, zero external toolchain) and **LLVM IR** (maximum native `-O3` + AVX2/NEON speed), reusing Verin's unboxed `f64`/`i32` lowering and hoisted `TypedArray` `(dp, len)` loop optimizations.
  - Sound fallback to the Tier 0 VM slow path whenever a runtime guard fails (e.g. dynamic type or `Proxy` passed into a typed TS function).
  - First dogfood target: AOT-compile Exocomp's own `rom/builtins.ts`.
- **Exit gate:** Typed TS numeric, JSON-transform, and `TypedArray` workloads achieve 5x-30x speedup over Tier 0 bytecode with 100% differential equivalence to Tier 0 and V8.

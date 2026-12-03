# Exocomp Technical Specification (RFC-2119)

- **Status:** Draft v0.1 (Pre-Implementation Normative Spec)
- **Implementation Language:** Verin (`unit` / `interface` / `impl` TP7-slim)
- **Targets:** LLVM Native (C ABI + CLI), Fast i64 WASM, Safe WASM

---

## 1. Conventions and Terminology

The key words **"MUST"**, **"MUST NOT"**, **"REQUIRED"**, **"SHALL"**, **"SHALL NOT"**, **"SHOULD"**, **"SHOULD NOT"**, **"RECOMMENDED"**, **"NOT RECOMMENDED"**, **"MAY"**, and **"OPTIONAL"** in this document are to be interpreted as described in BCP 14 (RFC 2119, RFC 8174) when, and only when, they appear in all capitals.

- **Host:** The embedding application (agent runtime, CLI, Go/Rust/Python/Node process, or browser) that instantiates and drives Exocomp isolates.
- **Isolate:** A single self-contained Exocomp execution instance with its own bounded mutable arena, VM stack, fuel budget, and capability manifest.
- **Guest Code:** JavaScript or TypeScript source code compiled and executed inside an Isolate.
- **ROM Heap:** The immutable, read-only slab region containing frozen built-in intrinsics and precompiled stdlib bytecode shared across all Isolates.
- **Tool Call:** A structured, asynchronous invocation of a Host-registered capability function from Guest Code.

---

## 2. Language Profile

### 2.1 Execution Mode
1. Every Guest Code module and script **MUST** be parsed and executed in ECMAScript Strict Mode (`"use strict"` semantics unconditionally).
2. Implementations **MUST NOT** provide a sloppy-mode fallback flag.
3. Top-level `await` **MUST** be supported in module and Code Mode script entrypoints.

### 2.2 Supported ECMAScript Features
Conformant Tier 0 implementations **MUST** support ES2023+ core language features, including:
- Lexical bindings (`const`, `let`, `var` in strict mode), closures, rest/spread parameters, default parameters, destructuring.
- Arrow functions, `function`, `class` (inheritance, `super`, getters/setters, static/private fields `#x`), `async`/`await`, `function*` generators, `for..of`, `for..in`, `try`/`catch`/`finally`.
- Optional chaining (`?.`), nullish coalescing (`??`), logical assignment (`&&=`, `||=`, `??=`), template literals, tagged templates, `Symbol`, `BigInt` (Phase 2+).
- `Proxy` and `Reflect` (Section 3.5).
- Static ES module `import` and `export` resolved strictly against a Host-provided module map or static bundle.

### 2.3 Native TypeScript Support
1. The parser **MUST** accept TypeScript syntax directly without requiring an external transpiler (`tsc`, `esbuild`, `swc`).
2. Erasable TypeScript constructs (`type`, `interface`, type annotations `: T`, generics, `as`, `satisfies`, `implements`, `readonly`, `public`/`private`/`protected`, `override`, `declare`, `import type`, `export type`) **MUST** be parsed and recorded in a **Type Sidecar** table keyed by AST/IR node ID rather than discarded blindly.
3. Non-erasable TypeScript constructs **MUST** be lowered statically prior to IR generation:
   - `enum` and `const enum` **MUST** lower to frozen constant objects / integer literals.
   - Constructor parameter properties (`constructor(public readonly x: number)`) **MUST** lower to explicit field assignments at the start of the constructor body.
4. Type errors **SHOULD NOT** block default Code Mode execution when running in fast-strip mode, unless the Host explicitly enables strict type-checking mode (`typeCheck: "strict"`).

### 2.4 Explicitly Forbidden Constructs (Zero-`eval` Guarantee)
1. The compiler and runtime **MUST** reject the following constructs with a deterministic `CompileError` or `SecurityError`:
   - Direct or indirect `eval(...)`
   - `Function(...)`, `new Function(...)`, `AsyncFunction(...)`, `GeneratorFunction(...)`
   - The `with (...)` statement
   - Dynamic `import(expr)` where `expr` is not statically resolved by the Host's explicit allowlist (disabled by default)
   - `arguments.callee` and `arguments.caller`
   - `__proto__` mutator assignment (`obj.__proto__ = ...` and `Object.setPrototypeOf` on ROM or frozen objects)
2. All lexical scopes **MUST** be 100% statically closed at compile time. The VM **MUST NOT** implement dynamic scope-chain name lookup.

---

## 3. Memory Model and Value Representation

### 3.1 64-Bit NaN-Boxed `JSVal`
Every runtime value **MUST** be represented as a 64-bit `i64` (`JSVal`) using IEEE-754 quiet NaN-boxing via Verin's `f64.toBits` and `f64.fromBits` (or lossless `f64.bitsLo`/`f64.bitsHi`/`f64.fromHalves` on 3-engine Safe WASM builds):

| Bit Range `[63:48]` (16-bit Tag) | Payload `[47:0]` | Kind |
| :--- | :--- | :--- |
| `< 0xfff8` | IEEE-754 `f64` bits | `number` (unboxed IEEE-754 double, canonicalized quiet NaN `0x7ff8_0000_0000_0000`) |
| `0xfff8` | `0x0000` = `undefined`, `0x0001` = `null`, `0x0002` = `false`, `0x0003` = `true` | Primitives / Booleans |
| `0xfff9` | Low 32 bits = signed `i32` | Small Integer (`Smi`, fast bitwise / array index path) |
| `0xfffa` | Low 32 bits = `u32` handle | `String` (UTF-8 slice in ROM or Isolate string slab) |
| `0xfffb` | Low 32 bits = `u32` handle | `Object` / `Array` / `Map` / `Set` / `Promise` / `Proxy` |
| `0xfffc` | Low 32 bits = `u32` handle | `Closure` / `NativeFn` / `AsyncFrame` |
| `0xfffd` | Low 32 bits = `u32` handle | `TypedArray` / `ArrayBuffer` / `RegExp` |
| `0xfffe` | Low 32 bits = `u32` id | `Symbol` / `BigInt` |

```mermaid
flowchart LR
    subgraph JSVal ["64-bit JSVal (i64)"]
        T["Bits 63..48: Tag (16 bits)"]
        Z["Bits 47..32: Reserved / Subtag (16 bits)"]
        H["Bits 31..0: u32 Arena Handle or i32 Smi (32 bits)"]
    end
    H --> B31["Bit 31: 1 = Frozen ROM Slab, 0 = Isolate Mutable Slab"]
    H --> IDX["Bits 30..0: Direct Typed-Array Slab Index (up to 2B entries)"]
```

### 3.2 `u32` Arena Slabs and Memory Safety
1. All heap references inside `JSVal` **MUST** be `u32` indices into typed Verin array slabs (`objects`, `slots`, `arrays`, `strBytes`, `strMeta`, `closures`, `proxies`, `buffers`). The VM **MUST NOT** store raw host memory pointers inside `JSVal`.
2. Every slab lookup **MUST** be bounds-checked against the active slab length (automatically enforced by Verin's `i64` bounds checks).
3. Each Isolate **MUST** enforce a configurable hard byte cap (`maxMemoryBytes`, **RECOMMENDED** default `16 MiB`). Any allocation that would exceed `maxMemoryBytes` (after triggering a GC cycle) **MUST** abort the Isolate cleanly with an `OutOfMemory` fault without crashing or corrupting the Host.

### 3.3 Frozen Shared ROM Intrinsics
1. All standard built-in constructors and prototypes (`Object.prototype`, `Array.prototype`, `Function.prototype`, `String.prototype`, `Promise.prototype`, `Map.prototype`, `Set.prototype`, `JSON`, `Math`, etc.) **MUST** reside in the read-only ROM heap (`handle & 0x8000_0000 != 0`).
2. Any write, property definition, deletion, or prototype mutation targeting a ROM handle **MUST** throw a `TypeError`.
3. Booting a new Isolate **SHOULD** take `< 100 us` and allocate `< 100 KB` by zero-copy sharing the ROM slabs across all Isolates.

### 3.4 Hidden Classes (Shapes) and Inline Caches
1. Ordinary JS objects **MUST** store `(shapeId: u32, slotsOffset: u32, slotsLen: u32)` rather than per-object hash maps.
2. Property additions **MUST** transition along a shared Shape tree (`parentShapeId + internedKeyId -> childShapeId`).
3. Object literals and TypeScript `class` constructors with static field layouts **SHOULD** pre-allocate compile-time Shapes so initialization writes directly into flat slot offsets.
4. Bytecode property access instructions (`GET_PROP`, `SET_PROP`) **MUST** support at least a 1-slot monomorphic Inline Cache `(cachedShapeId, cachedOffset)` (and **MAY** support 2-4 slot polymorphic caches in Phase 4).

### 3.5 `Proxy` and `Reflect` Semantics
1. `Proxy` objects **MUST** use a dedicated reserved Shape ID (`SHAPE_PROXY = 0`) pointing to an entry `{ target: JSVal, handler: JSVal, revoked: bool }` in the Isolate's `proxies` slab.
2. Non-proxy property accesses **MUST NOT** incur any extra branch beyond the normal Inline Cache `shapeId == cachedShapeId` check (since `cachedShapeId` is never `SHAPE_PROXY`).
3. `Proxy` **MUST** support traps `get`, `set`, `has`, `deleteProperty`, `ownKeys`, `getOwnPropertyDescriptor`, `defineProperty`, `getPrototypeOf`, `setPrototypeOf`, `isExtensible`, `preventExtensions`, `apply`, and `construct`, plus `Proxy.revocable(target, handler)`.
4. Every `Proxy` trap invocation **MUST** debit fuel and increment the VM call-stack depth counter so recursive traps terminate deterministically with `RangeError` or `OutOfFuel`.
5. `Reflect.*` **MUST** expose the corresponding default internal operations.

### 3.6 Garbage Collection
1. Isolates **MUST** reclaim unreachable heap slab entries via a tracing collector (nursery + mark-sweep using Verin `bitset` mark arrays) whenever allocation pressure crosses a threshold or approaches `maxMemoryBytes`.
2. All VM operand registers, call frames, microtask queues, and pending tool-call frames **MUST** live in explicit Verin arrays scanned directly as GC roots.

---

## 4. Compilation Pipeline and Bytecode Verifier

### 4.1 3-Address Register IR
1. Both Tier 0 (Bytecode VM) and Tier 1 (AOT Backend) **MUST** consume the same 3-address Register IR (`dst = op src1, src2`).
2. Each IR function **MUST** declare fixed metadata: `numRegs`, `numParams`, `upvalueSpecs[]`, `constPool[]`, `shapeHints[]`, `exceptionTable[]`, `isAsync`, `isGenerator`, and optional `typeSidecarId`.

### 4.2 Fixed-Width Register Bytecode ISA
1. Bytecode instructions **SHOULD** use fixed 32-bit words (`u32[]`) encoded as `(op: u8, a: u8, b: u8, c: u8)` or `(op: u8, a: u8, imm16: u16)` so instruction fetch and jump offsets are aligned and compact.
2. The VM dispatch loop **MUST** dispatch on dense integer opcodes via Verin `match op { ... }` so Verin automatically emits WASM `br_table` and LLVM `switch i32` jump tables.

### 4.3 Mandatory Pre-Execution Bytecode Verification
Before an Isolate executes any bytecode module, a static **Bytecode Verifier** **MUST** validate and reject any module that violates:
1. Every opcode is a defined ISA opcode.
2. Every register index `r` satisfies `0 <= r < fn.numRegs`.
3. Every jump target `pc` lands on a valid instruction boundary within `0 <= pc < fn.codeLen`.
4. Every constant pool index, function index, shape ID, and upvalue index is within table bounds.
5. Exception handler ranges `[tryStart, tryEnd)` and `catchPc` are valid instruction offsets.
6. Every backward branch (`targetPc <= currentPc`) and function call is instrumented with a fuel check.

---

## 5. Async Execution and Code Mode Host Tool ABI

### 5.1 Flat State-Machine Lowering for `async` / `await`
1. `async` functions and `function*` generators **MUST** be lowered at compile time into flat heap-allocated `AsyncFrame` state machines storing `(fnId, statePc, regs[], pendingPromiseId)`.
2. Suspending at an `await` expression **MUST NOT** retain any host OS thread or native C/Verin call-stack frame.

### 5.2 Host Tool Registration and Static Capability Audit
1. The Host **MUST** declare available tools in a **Capability Manifest** (`toolName`, optional JSON Schema for parameters, `maxCalls`, and allowed namespaces).
2. Prior to execution, the compiler **MUST** emit a **Static Tool Manifest** listing every static tool symbol path referenced by the Guest script (e.g. `tools.github.listIssues`, `tools.db.query`).
3. If the Guest script references a tool forbidden by the Host's policy, the Host **MAY** reject the script before allocating an Isolate.
4. Runtime calls through dynamic `Proxy` tool namespaces **MUST** still be checked against the Host's Capability Manifest at yield time.

### 5.3 Suspension and Parallel Batching Protocol
1. When execution reaches an unresolved Host Tool `Promise` and the microtask queue drains, the VM **MUST** transition to `Suspended` and return a structured yield envelope:
   ```json
   {
     "status": "suspended",
     "calls": [
       { "callId": 1, "tool": "github.listIssues", "args": [{ "repo": "visionik/verin" }] },
       { "callId": 2, "tool": "db.query", "args": ["SELECT count(*) FROM jobs"] }
     ],
     "fuelUsed": 1420,
     "memBytes": 38912
   }
   ```
2. When Guest Code executes `await Promise.all([tools.a(), tools.b()])`, the VM **MUST** evaluate all synchronous initiation steps before suspending so the Host receives all independent pending tool calls in a **single parallel batch**.
3. The Host resumes execution by supplying `{ callId, ok, value | error }[]` for one or more pending calls.

### 5.4 Isolate Snapshots (Checkpoint and Resume)
1. While an Isolate is in the `Suspended` state, the Host **MUST** be able to invoke `snapshot()` to serialize the Isolate's state into a self-contained binary blob (`u8[]`).
2. Because all heap references are `u32` slab indices and all `async` frames live in the heap slabs, `snapshot()` and `restore(bytes)` **MUST NOT** require pointer swizzling.
3. Restoring a snapshot **MUST** validate a format version header, ROM hash checksum, and slab length bounds before resuming.

```mermaid
flowchart LR
    SUSP["Suspended Isolate (u32 Slabs + AsyncFrames + Microtasks)"] --> SER["snapshot(): Header + ROM Hash + Flat Slabs"]
    SER --> BLOB["Portable Binary Blob (SQLite / S3 / Disk)"]
    BLOB --> CHECK["restore(): Verify Version + ROM Hash + Bounds"]
    CHECK --> RES["Resumed Isolate (Exact State Restored)"]
```

---

## 6. Security, Sandboxing, and Deterministic Limits

1. **Zero JIT / W^X Invariant:** Tier 0 Code Mode execution **MUST NOT** allocate writable-and-executable (`RWX`) memory or generate machine code at runtime from Guest Code.
2. **Deterministic Fuel Metering:**
   - Every Isolate **MUST** accept an explicit `fuelLimit: i64`.
   - Every loop back-edge, function call, `Proxy` trap, regex step, and heap allocation **MUST** decrement fuel.
   - Exhausting fuel **MUST** terminate execution deterministically with an `OutOfFuel` fault (never hanging).
3. **Call-Stack Depth Cap:** Every Isolate **MUST** enforce `maxCallDepth` (default `256`); exceeding it **MUST** throw a catchable `RangeError("Maximum call stack size exceeded")` (or fault if uncaught).
4. **ReDoS-Proof RegExp:** The built-in `RegExp` engine **MUST** execute in guaranteed linear time `O(textLen * patternStates)` via a Thompson NFA / DFA simulation (with fuel debited per step). Catastrophic exponential backtracking **MUST NOT** be possible.
5. **Zero Ambient Authority:**
   - The compiled Exocomp binary **MUST** build cleanly under Verin's default-deny `--allow-cap` mode with zero ambient `fs`, `net`, `os`, `env`, or `exec` imports.
   - `Date.now()` and `Math.random()` **MUST** be deterministic by default (virtual clock + seeded PRNG supplied by the Host) unless the Host explicitly injects live wall-clock or CSPRNG providers.
6. **VM Structural Invariants:** Core VM structs (`VmState`, `Arena`, `ShapeTable`) **SHOULD** declare Verin `struct` `invariant`s (e.g. `0 <= self.sp <= self.stackCap`, `self.fuel >= 0`) verified in Safe WASM and exportable to Verin's formal provers (Z3, Lean 4, TLA+).

---

## 7. Standard Library Split

1. **Verin-Native Core Kernels (`src/stdlib/*.verin`):** Data-intensive and security-critical intrinsics (`JSON`, `Map`, `Set`, `String` search/split/slice, `TypedArray`, `ArrayBuffer`, `DataView`, `TextEncoder`/`TextDecoder`, `URL`, `Math`, `Object.*`, NFA `RegExp`, `crypto`) **MUST** be implemented in pure Verin `unit`s (reusing Verin's `packages/std/*` where available) so they compile to native LLVM `-O3` / SIMD and Fast WASM without C runtime bloat.
2. **Frozen-ROM TypeScript Wrappers (`rom/builtins.ts`):** Higher-order callback methods (`Array.prototype.map`, `filter`, `reduce`, `flatMap`, `some`, `every`, `find`, `sort`, `Promise.all`, `Promise.race`, `Promise.allSettled`) **SHOULD** be written in strict TypeScript and precompiled into the frozen ROM bytecode image so guest callbacks execute cleanly inside the VM frame loop with full exception, fuel, and `await` support.

---

## 8. Tier 1 AOT Compilation Contract (Phase 5)

1. AOT compilation **MUST** run offline or ahead of execution from the exact same 3-address Register IR and Type Sidecar used by Tier 0.
2. **Soundness Requirement:** Every AOT-compiled TypeScript function **MUST** produce bit-for-bit identical observable results to Tier 0 bytecode execution for all inputs, including untyped JS callers and `Proxy` arguments.
3. **Boundary Guards & Fallback:**
   - At entry to a type-specialized AOT function, the compiler **MUST** emit fast tag/shape guards for every annotated parameter (`isNumber`, `isSmi`, `isShape(S)`, `isUint8Array`).
   - If any guard fails (for example, a caller passes a `Proxy` or a string where `number` was annotated), execution **MUST** fall back cleanly to the Tier 0 VM / generic dynamic path rather than causing undefined behavior.
4. **Target Backends:**
   - **Direct WASM AOT Emitter (`aot/wasm_aot.verin`):** **SHOULD** emit standalone `.wasm` binary modules directly in Verin with zero external toolchain dependencies.
   - **LLVM IR AOT Emitter (`aot/llvm_aot.verin`):** **MAY** emit LLVM `.ll` IR for offline native `-O3` + SIMD compilation, sharing the exact `JSVal` / `u32` arena ABI with Tier 0.

---

## 9. Conformance, Differential Testing, and Safety Audits

1. **4-Way Differential Parity:** Every test suite **MUST** assert identical results across:
   - Exocomp on Verin **Safe WASM**
   - Exocomp on Verin **Fast i64 WASM**
   - Exocomp on Verin **LLVM Native**
   - Reference **Node.js (V8)** oracle
2. **Test262 Subset:** Phases 2 through 5 **MUST** track pass rates on a curated strict-mode, no-`eval` `Test262` suite.
3. **Continuous Safety Audits:** Every release milestone **MUST** pass:
   - Native builds compiled with `-fsanitize=address,undefined` (ASAN/UBSAN clean).
   - Randomized differential fuzzing of the JS/TS parser, Bytecode Verifier, and VM against V8.
   - Verin `verifyWasm` and `nm -u` symbol audit verifying zero ambient OS capability leaks.

---

## 10. Normative Tier 0 Register Bytecode ISA

Every instruction is a fixed 32-bit little-endian word (`u32`) in `code: u32[]`:
- **Format R (`ABC`):** `[31:24] = c: u8`, `[23:16] = b: u8`, `[15:8] = a: u8`, `[7:0] = op: u8`
- **Format I (`ABx`):** `[31:16] = bx: u16` (unsigned 16-bit constant/jump/slot index), `[15:8] = a: u8`, `[7:0] = op: u8`
- **Format S (`AsBx`):** `[31:16] = sbx: i16` (signed 16-bit relative jump offset from `pc + 1`), `[15:8] = a: u8`, `[7:0] = op: u8`

The VM dispatch loop **MUST** match `op = word.and(255)` via Verin `match op { ... }` so Verin lowers it to a dense WASM `br_table` / LLVM `switch i32` jump table.

### 10.1 Core Opcode Table (`0x00`..`0x3F`)

| Hex | Mnemonic | Format | Semantics | Fuel |
| :--- | :--- | :--- | :--- | ---: |
| `0x00` | `NOP` | `ABC` | No operation | 1 |
| `0x01` | `LOAD_CONST` | `ABx` | `R[a] = constPool[bx]` | 1 |
| `0x02` | `LOAD_PRIM` | `ABC` | `R[a] = prim(b)` (`0=undef, 1=null, 2=false, 3=true`) | 1 |
| `0x03` | `LOAD_SMI` | `AsBx` | `R[a] = mkSmi(sbx)` | 1 |
| `0x04` | `MOV` | `ABC` | `R[a] = R[b]` | 1 |
| `0x05` | `GET_UPVAL` | `ABx` | `R[a] = upvals[bx].get()` | 1 |
| `0x06` | `SET_UPVAL` | `ABx` | `upvals[bx].set(R[a])` | 1 |
| `0x07` | `CLOSE_UPVAL` | `ABC` | Close open upvalues at or above register `a` | 1 |
| `0x08` | `GET_GLOBAL` | `ABx` | `R[a] = romOrGlobal[bx]` (throws `ReferenceError` if uninitialized) | 1 |
| `0x09` | `ADD` | `ABC` | `R[a] = jsAdd(R[b], R[c])` (fast `Smi`/`f64` path, else string concat / `ToPrimitive`) | 1 |
| `0x0A` | `SUB` | `ABC` | `R[a] = jsNumSub(R[b], R[c])` | 1 |
| `0x0B` | `MUL` | `ABC` | `R[a] = jsNumMul(R[b], R[c])` | 1 |
| `0x0C` | `DIV` | `ABC` | `R[a] = jsNumDiv(R[b], R[c])` | 1 |
| `0x0D` | `MOD` | `ABC` | `R[a] = jsNumMod(R[b], R[c])` | 1 |
| `0x0E` | `POW` | `ABC` | `R[a] = jsNumPow(R[b], R[c])` | 2 |
| `0x0F` | `NEG` | `ABC` | `R[a] = jsNeg(R[b])` | 1 |
| `0x10` | `BIT_OP` | `ABC` | `R[a] = jsBitOp(subop, R[b], R[c])` (or split `BAND/BOR/BXOR/SHL/SHR/USHR` in `0x10..0x15`) | 1 |
| `0x16` | `NOT` | `ABC` | `R[a] = mkBool(!jsTruthy(R[b]))` | 1 |
| `0x17` | `TYPEOF` | `ABC` | `R[a] = jsTypeof(R[b])` (ROM string handle) | 1 |
| `0x18` | `EQ_STRICT` | `ABC` | `R[a] = mkBool(jsStrictEq(R[b], R[c]))` (`===`) | 1 |
| `0x19` | `EQ_LOOSE` | `ABC` | `R[a] = mkBool(jsAbstractEq(R[b], R[c]))` (`==`) | 2 |
| `0x1A` | `LT` | `ABC` | `R[a] = mkBool(jsLt(R[b], R[c]))` (`<`) | 1 |
| `0x1B` | `LE` | `ABC` | `R[a] = mkBool(jsLe(R[b], R[c]))` (`<=`) | 1 |
| `0x1C` | `IN_OP` | `ABC` | `R[a] = mkBool(jsHasProp(R[c], R[b]))` (`b in c`, triggers Proxy `has`) | 2 |
| `0x1D` | `INSTANCEOF` | `ABC` | `R[a] = mkBool(jsInstanceof(R[b], R[c]))` | 2 |
| `0x1E` | `JMP` | `AsBx` | `pc += sbx`; if `sbx < 0` MUST debit loop-back-edge fuel | 1 |
| `0x1F` | `JMP_IF_FALSE` | `AsBx` | If `!jsTruthy(R[a])`, `pc += sbx` (backward jump debits fuel) | 1 |
| `0x20` | `JMP_IF_TRUE` | `AsBx` | If `jsTruthy(R[a])`, `pc += sbx` (backward jump debits fuel) | 1 |
| `0x21` | `JMP_IF_NULLISH` | `AsBx` | If `R[a] == null \|\| R[a] == undefined`, `pc += sbx` (for `?.` and `??`) | 1 |
| `0x22` | `NEW_OBJECT` | `ABx` | `R[a] = allocObject(shapeHintId = bx)` | 2 |
| `0x23` | `NEW_ARRAY` | `ABC` | `R[a] = allocArray(cap = b)` (initializes `c` elements from `R[a+1..a+c]`) | 2 |
| `0x24` | `NEW_CLOSURE` | `ABx` | `R[a] = allocClosure(fnId = bx)` (captures upvalues per `fn.upvalueSpecs`) | 3 |
| `0x25` | `GET_PROP_IC` | `ABC` | `R[a] = getPropIC(R[b], icSlot = c)` (1-slot IC; Proxy slow path if `shapeId == 0`) | 1 |
| `0x26` | `SET_PROP_IC` | `ABC` | `setPropIC(R[a], icSlot = c, R[b])` (throws `TypeError` on ROM/frozen) | 2 |
| `0x27` | `GET_ELEM` | `ABC` | `R[a] = getElem(R[b], R[c])` (fast dense array / TypedArray `i32` index path) | 1 |
| `0x28` | `SET_ELEM` | `ABC` | `setElem(R[a], R[b], R[c])` | 2 |
| `0x29` | `DEL_PROP` | `ABC` | `R[a] = mkBool(delProp(R[b], R[c]))` (triggers Proxy `deleteProperty`) | 2 |
| `0x2A` | `CALL` | `ABC` | `R[a] = call(fn = R[a], this = undefined, args = R[a+1..a+b])` (debits fuel, checks `maxCallDepth`) | 3 |
| `0x2B` | `CALL_METHOD` | `ABC` | `R[a] = call(fn = R[a], this = R[a+1], args = R[a+2..a+1+b])` | 3 |
| `0x2C` | `CONSTRUCT` | `ABC` | `R[a] = construct(ctor = R[a], args = R[a+1..a+b])` (triggers Proxy `construct`) | 4 |
| `0x2D` | `CALL_SPREAD` | `ABC` | `R[a] = callWithSpread(fn = R[a], this = R[b], argArray = R[c])` | 4 |
| `0x2E` | `RETURN` | `ABC` | Pop frame and return `R[a]` (or resolve `AsyncFrame` promise) | 1 |
| `0x2F` | `THROW` | `ABC` | Unwind frames via `exceptionTable` with thrown value `R[a]` | 2 |
| `0x30` | `AWAIT` | `ABC` | Suspend current `AsyncFrame` on `R[a]` (`Promise.resolve(R[a])`); resume stores value in `R[b]` | 3 |
| `0x31` | `YIELD` | `ABC` | Yield `R[a]` from `Generator` frame; next input stored in `R[b]` | 2 |
| `0x32` | `ITER_INIT` | `ABC` | `R[a] = getIterator(R[b])` | 2 |
| `0x33` | `ITER_NEXT` | `ABC` | Advance iterator `R[b]`; stores value in `R[a]`, done flag in `R[c]` | 2 |
| `0x34` | `NEW_CLASS` | `ABx` | Construct class constructor + frozen/sealable prototype from class descriptor `bx` | 4 |
| `0x35` | `SUPER_GET` | `ABC` | `R[a] = getSuperProp(this = R[b], icSlot = c)` | 2 |
| `0x36` | `NEW_PROXY` | `ABC` | `R[a] = allocProxy(target = R[b], handler = R[c])` (`shapeId = SHAPE_PROXY`) | 3 |
| `0x37` | `TOOL_CALL` | `ABx` | Invoke Host capability tool `bx` with arg array `R[a]`; returns pending `Promise` handle in `R[a]` | 5 |
| `0x38` | `ENTER_FINALLY` | `ABx` | Record pending abrupt completion for `finally` block `bx` | 1 |
| `0x39` | `EXIT_FINALLY` | `ABC` | Resume pending `return`/`throw` if abrupt, else fall through | 1 |

*Note:* Implementations **MAY** split `BIT_OP` (`0x10..0x15`) into dedicated single-opcodes (`BAND`, `BOR`, `BXOR`, `SHL`, `SHR`, `USHR`) and add Phase 4 superinstructions in `0x40..0x7F` without breaking verifier invariants.

---

## 11. Normative Verin Arena & VM Struct Layouts

All core runtime state **MUST** use flat Verin typed arrays and strict TP7 `unit` / `interface { ... }` / `impl { ... }` encapsulation with structural `invariant`s:

```verin
unit vm_state

interface {
  const SHAPE_PROXY: int = 0
  const ROM_HANDLE_BIT: int = 2147483648 // 0x80000000

  struct ObjectSlab {
    /// Parallel SoA fields per object handle (index = handle & 0x7fffffff)
    shapeId: u32[]
    protoHandle: u32[]
    slotsOff: u32[]
    slotsLen: u32[]
    flags: u8[]         // bit 0 = extensible, bit 1 = sealed, bit 2 = frozen, bit 3 = gcMark
    slots: i64[]        // Contiguous JSVal property storage
    count: int
    invariant self.count >= 0
  }

  struct ProxySlab {
    target: i64[]       // JSVal
    handler: i64[]      // JSVal
    revoked: u8[]       // 0 = active, 1 = revoked
    count: int
    invariant self.count >= 0
  }

  struct VmState {
    regs: i64[]         // Flat operand register stack (JSVal)
    sp: int
    stackCap: int
    fp: int             // Active call-frame depth
    maxCallDepth: int
    fuel: int
    memBytes: int
    maxMemoryBytes: int
    invariant self.sp >= 0
    invariant self.sp <= self.stackCap
    invariant self.fp >= 0
    invariant self.fp <= self.maxCallDepth
    invariant self.fuel >= 0
    invariant self.memBytes >= 0
    invariant self.memBytes <= self.maxMemoryBytes
  }
}
```

---

## 12. Normative Snapshot Binary Wire Format

A snapshot produced by `snapshot()` **MUST** be a little-endian byte stream (`u8[]`) with the following layout:

| Offset | Size | Field | Requirement |
| :--- | ---: | :--- | :--- |
| `0` | 4 B | `magic` | **MUST** equal ASCII `"EXOC"` (`0x45 0x58 0x4F 0x43`) |
| `4` | 2 B | `version` | Format version `u16` (`1` for v0.1); `restore()` **MUST** reject unknown versions |
| `6` | 2 B | `flags` | Bit flags (`bit 0 = compressed`, default `0`) |
| `8` | 32 B | `romSha256` | SHA-256 of the frozen ROM heap; `restore()` **MUST** reject mismatch |
| `40` | 8 B | `fuelRemaining` | Remaining fuel (`i64`) |
| `48` | 8 B | `memBytes` | Recorded isolate memory accounting (`i64`) |
| `56` | 4 B | `sectionCount` | Number of slab sections (`u32`) |
| `60` | var | `sections[]` | Repeated `{ sectionId: u8, elemSize: u8, pad: u16, byteLen: u32, payload: u8[byteLen] }` |
| `EOF-32` | 32 B | `checksum` | SHA-256 over bytes `[0 .. EOF-32)` (computed via Verin `std/crypto`); `restore()` **MUST** verify before loading |

Standard `sectionId` values:
- `1 = regs`, `2 = frames`, `3 = asyncFrames`, `4 = microtaskQueue`, `5 = pendingToolCalls`, `6 = objects`, `7 = objectSlots`, `8 = arrays`, `9 = strings`, `10 = shapes`, `11 = closures`, `12 = proxies`, `13 = typedArrays`, `14 = mapsAndSets`.

---

## 13. Normative Host ABI and Result Envelopes

### 13.1 C ABI (`exocomp.h`) and WASM Exports
Every native and WASM build **MUST** expose the following minimal Host API surface:

```c
typedef struct ExocompModule  ExocompModule;
typedef struct ExocompIsolate ExocompIsolate;

// Compile JS/TS source + run Bytecode Verifier + extract Static Tool Manifest (JSON)
ExocompModule* exocomp_compile(const char* src, size_t len, const char* opts_json,
                               char** out_manifest_json, char** out_err_json);
void           exocomp_module_free(ExocompModule* mod);

// Create a bounded Isolate from a verified module
ExocompIsolate* exocomp_new(const ExocompModule* mod, int64_t fuel_limit,
                            size_t max_mem_bytes, const char* policy_json);

// Run until Completed, Suspended (awaiting tool calls), or Faulted; returns JSON envelope
char* exocomp_step(ExocompIsolate* iso);

// Deliver parallel tool call results JSON and continue execution
char* exocomp_resume(ExocompIsolate* iso, const char* tool_results_json);

// Checkpoint / Restore a Suspended Isolate (Section 12 wire format)
uint8_t*        exocomp_snapshot(ExocompIsolate* iso, size_t* out_len);
ExocompIsolate* exocomp_restore(const ExocompModule* mod, const uint8_t* data, size_t len,
                                char** out_err_json);

void exocomp_free(ExocompIsolate* iso);
void exocomp_string_free(char* s);
```

### 13.2 Standard Result Envelopes (Compact JSON)
Every `exocomp_step` / `exocomp_resume` return value **MUST** be one of four tagged JSON objects:
1. **Completed:** `{"status":"completed","value":<json>,"fuelUsed":123,"memPeak":4096}`
2. **Suspended:** `{"status":"suspended","calls":[{"callId":1,"tool":"ns.fn","args":[...]}],"fuelUsed":123,"memBytes":4096}`
3. **Faulted:** `{"status":"faulted","kind":"OutOfFuel"|"OutOfMemory"|"UncaughtException"|"SecurityError","message":"...","line":12,"col":4,"fuelUsed":123}`
4. **Rejected (compile/policy):** `{"status":"rejected","kind":"SyntaxError"|"ForbiddenConstruct"|"VerifyError"|"PolicyViolation","message":"...","line":1,"col":1}`

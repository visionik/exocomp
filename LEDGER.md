# Exocomp Accretive Ledger

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `EXOCOMP_BETS=+name,-other` · `EXOCOMP_BETS=all` (skips `dilutive`) · `EXOCOMP_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 0 | `true` |
| **Banked** (folded into core) | 0 | core |
| **Open Bets** (testing) | 0 | `false` |
| **Dilutive** (rejected tombstones) | 0 | `false` |

## Unit Economics Scorecard

- **Scorecard version:** `1.0`
- **Minimum sample floor:** `12`

| Kind | Metric | Direction | Rule |
|---|---|---|---|
| Guardrail | `parityPassRate` | higher | 4-way parity (Safe WASM == Fast WASM == LLVM Native == Node.js V8) must remain 100% |
| Guardrail | `artifactBytes` | lower | Fast WASM artifact size must not bloat excessively |
| Objective | `benchMs` | lower | Total wall time across multi-workload JS/TS runtime benchmark suite |
| Objective | `p95EvalUs` | lower | p95 single-program evaluation latency |
| Objective | `compileMs` | lower | Verin + LLVM native build compile latency |
| Objective | `dxAxScore` | higher | Automated DX/AX/CLI capability & ergonomics scorecard (0..100) |

## Accretive (Live Defaults) (0)

_None._

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (0)

_None._

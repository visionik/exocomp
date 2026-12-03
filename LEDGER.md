# Exocomp Accretive Ledger

> Generated from the code registry. Lifecycle: **`bet`** (`default: false`) → **`accretive`** (`default: true`) | **`dilutive`** (`default: false`) → **`banked`** (flag removed into core).
> Toggle at runtime with `EXOCOMP_BETS=+name,-other` · `EXOCOMP_BETS=all` (skips `dilutive`) · `EXOCOMP_BETS=baseline`.

| Stage | Count | Default |
|---|---:|---|
| **Accretive** (proven, live) | 2 | `true` |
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

## Accretive (Live Defaults) (2)

| Bet | Metric | Evidence |
|---|---|---|
| `vmHotpathOutlineAndSelfClos` | benchMs, p95EvalUs, compileMs | paired n=15 (warmup=1, alpha=0.05): benchMs 183.2->94.6ms (-48.3%, 95% CI [-95.7,-81.4]ms, p<0.0001; Fast WASM -49.8%, Native -44.8%), p95EvalUs -70.2%, proxyTraps 104.5->12.4ms (8.4x), compileMs 65.4->54.8s (-16.2%), parity 100%. |
| `exocompCliAndStdio` | dxAxScore, parityPassRate | test/cli.test.ts 7/7 checks PASS: dxAxScore 0->100/100 (eval, run, check+static tool manifest, AX hints, content-addressed cache, --stdio NDJSON), parity 100%. |

## Banked (Permanent Core) (0)

_None._

## Open Bets (Opt-in) (0)

_None._

## Dilutive (Rejected Tombstones) (0)

_None._

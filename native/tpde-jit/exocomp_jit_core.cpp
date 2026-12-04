// Exocomp Zero-LLVM Direct TPDE Core JIT (`EXO1` Binary IR -> Native x86-64 / ARM64)
//
// Zero LLVM headers. Zero libLLVM. Zero dlsym.
// Baked-in runtime safety guards emitted into every compiled function:
//   - Deterministic fuel metering on every call & loop backedge (TRAP_OUT_OF_FUEL)
//   - Hard recursion depth limit on every call prologue (TRAP_STACK_OVERFLOW)
//   - Unsigned bounds-checked TypedArray/arena loads & stores (zero raw host pointers in IR)
//   - Bounded scratch arena capped by --max-mem (TRAP_OUT_OF_MEMORY)
//   - Integer-indexed 20-entry math allowlist (structurally impossible to call arbitrary symbols)
//
// Supports Linux x86-64 and native macOS Apple Silicon (MAP_JIT + x18 + sys_icache_invalidate).

#include <algorithm>
#include <bit>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <limits>
#include <optional>
#include <ranges>
#include <span>
#include <sstream>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "tpde/ElfMapper.hpp"
#include "tpde/IRAdaptor.hpp"
#include "tpde/ValLocalIdx.hpp"
#include "tpde/base.hpp"

#if defined(__x86_64__) || defined(_M_X64)
  #define EXO_ARCH_X64 1
  #include <emmintrin.h>
  #include "tpde/x64/CompilerX64.hpp"
#elif defined(__aarch64__) || defined(_M_ARM64)
  #define EXO_ARCH_A64 1
  #include <arm_neon.h>
  #include "tpde/arm64/CompilerA64.hpp"
#else
  #error "Unsupported architecture (requires x86-64 or ARM64)"
#endif

namespace exo {

using tpde::u8;
using tpde::u16;
using i16 = int16_t;
using tpde::u32;
using tpde::u64;
using tpde::i32;
using tpde::i64;

// ============================================================================
// 1. Runtime Safety Context (passed as hidden arg 0 to every JIT'd function)
// ============================================================================
enum TrapCode : u32 {
  TRAP_NONE = 0,
  TRAP_OUT_OF_FUEL = 1,
  TRAP_STACK_OVERFLOW = 2,
  TRAP_OUT_OF_BOUNDS = 3,
  TRAP_OUT_OF_MEMORY = 4,
};

struct alignas(16) ExoCtx {
  i64 fuel;          // offset 0
  u32 depth;         // offset 8
  u32 maxDepth;      // offset 12
  u32 trapCode;      // offset 16
  u32 scratchCap;    // offset 20
  u8 *scratchBase;   // offset 24
};
static_assert(offsetof(ExoCtx, fuel) == 0);
static_assert(offsetof(ExoCtx, depth) == 8);
static_assert(offsetof(ExoCtx, maxDepth) == 12);
static_assert(offsetof(ExoCtx, trapCode) == 16);
static_assert(offsetof(ExoCtx, scratchCap) == 20);
static_assert(offsetof(ExoCtx, scratchBase) == 24);

static const char *trapName(u32 code) {
  switch (code) {
  case TRAP_NONE: return "none";
  case TRAP_OUT_OF_FUEL: return "OutOfFuel";
  case TRAP_STACK_OVERFLOW: return "RangeError";
  case TRAP_OUT_OF_BOUNDS: return "OutOfBounds";
  case TRAP_OUT_OF_MEMORY: return "OutOfMemory";
  default: return "Trap";
  }
}

// ============================================================================
// 2. Hardcoded Allowlisted Math & Memory Helpers (ZERO dlsym!)
// ============================================================================
extern "C" {
static double exo_h_frem(double a, double b) { return std::fmod(a, b); }
static double exo_h_fmin(double a, double b) {
  if (std::isnan(a)) return a;
  if (std::isnan(b)) return b;
  if (a == 0.0 && b == 0.0) return (std::signbit(a) || std::signbit(b)) ? -0.0 : 0.0;
  return a < b ? a : b;
}
static double exo_h_fmax(double a, double b) {
  if (std::isnan(a)) return a;
  if (std::isnan(b)) return b;
  if (a == 0.0 && b == 0.0) return (!std::signbit(a) || !std::signbit(b)) ? 0.0 : -0.0;
  return a > b ? a : b;
}
static double exo_h_round(double x) {
  // Exact ECMA-262 Math.round (ties toward +Infinity, preserves -0.0 for [-0.5, -0))
  double ax = std::fabs(x);
  if (!(ax < 4503599627370496.0)) return x; // NaN, Inf, or already integer
  if (x < 0.0 && x >= -0.5) return -0.0;
  double fl = std::floor(x);
  return (x - fl >= 0.5) ? (fl + 1.0) : fl;
}
static double exo_h_hypot(double a, double b) {
  double ax = std::fabs(a), ay = std::fabs(b);
  if (std::isinf(ax) || std::isinf(ay)) return std::numeric_limits<double>::infinity();
  if (std::isnan(ax) || std::isnan(ay)) return std::numeric_limits<double>::quiet_NaN();
  double sc = ax > ay ? ax : ay;
  if (sc == 0.0) return 0.0;
  double r0 = ax / sc, r1 = ay / sc;
  return sc * std::sqrt(r0 * r0 + r1 * r1);
}
static double exo_h_sign(double x) {
  if (x > 0.0) return 1.0;
  if (x < 0.0) return -1.0;
  return x; // preserves +0, -0, NaN
}
static double exo_h_clz32(double x) {
  u32 v = static_cast<u32>(static_cast<i32>(static_cast<i64>(x)));
  if (v == 0) return 32.0;
  return static_cast<double>(__builtin_clz(v));
}
static double exo_h_exp(double x) { return std::exp(x); }
static double exo_h_exp2(double x) { return std::exp2(x); }
static double exo_h_log(double x) { return std::log(x); }
static double exo_h_log2(double x) { return std::log2(x); }
static double exo_h_log10(double x) { return std::log10(x); }
static double exo_h_sin(double x) { return std::sin(x); }
static double exo_h_cos(double x) { return std::cos(x); }
static double exo_h_tan(double x) { return std::tan(x); }
static double exo_h_tanh(double x) { return std::tanh(x); }
static double exo_h_pow(double a, double b) { return std::pow(a, b); }
static double exo_h_atan2(double a, double b) { return std::atan2(a, b); }
static double exo_h_is_int(double x) {
  return (std::isfinite(x) && std::trunc(x) == x) ? 1.0 : 0.0;
}
static double exo_h_is_safe_int(double x) {
  return (std::fabs(x) <= 9007199254740991.0 && std::trunc(x) == x) ? 1.0 : 0.0;
}
static double exo_h_arr_zero(ExoCtx *ctx, double offF, double lenF) {
  u64 off = static_cast<u64>(offF);
  u64 len = static_cast<u64>(lenF);
  if (off + len <= static_cast<u64>(ctx->scratchCap) && off + len >= off) {
    std::memset(ctx->scratchBase + off, 0, static_cast<size_t>(len));
  } else {
    ctx->trapCode = TRAP_OUT_OF_MEMORY;
  }
  return 0.0;
}
static double exo_h_dyn_load(ExoCtx *ctx, double ekF, double offF, double idxF) {
  int ek = static_cast<int>(ekF);
  i64 offI = static_cast<i64>(offF);
  i64 idxI = static_cast<i64>(idxF);
  if (offI < 0 || idxI < 0) return std::numeric_limits<double>::quiet_NaN();
  u64 eb = (ek == 1) ? 8 : (ek == 3 ? 1 : 4);
  u64 pos = static_cast<u64>(offI) + static_cast<u64>(idxI) * eb;
  if (pos < static_cast<u64>(offI) || pos + eb > static_cast<u64>(ctx->scratchCap)) {
    return std::numeric_limits<double>::quiet_NaN();
  }
  const u8 *p = ctx->scratchBase + pos;
  if (ek == 1) { double d; std::memcpy(&d, p, 8); return d; }
  if (ek == 2) { i32 v; std::memcpy(&v, p, 4); return static_cast<double>(v); }
  if (ek == 3) { return static_cast<double>(*p); }
  float f; std::memcpy(&f, p, 4); return static_cast<double>(f);
}
static double exo_h_dyn_store(ExoCtx *ctx, double ekF, double offF, double idxF, double valF) {
  int ek = static_cast<int>(ekF);
  i64 offI = static_cast<i64>(offF);
  i64 idxI = static_cast<i64>(idxF);
  if (offI < 0 || idxI < 0) return 0.0;
  u64 eb = (ek == 1) ? 8 : (ek == 3 ? 1 : 4);
  u64 pos = static_cast<u64>(offI) + static_cast<u64>(idxI) * eb;
  if (pos < static_cast<u64>(offI) || pos + eb > static_cast<u64>(ctx->scratchCap)) return 0.0;
  u8 *p = ctx->scratchBase + pos;
  if (ek == 1) { std::memcpy(p, &valF, 8); }
  else if (ek == 2) { i32 v = static_cast<i32>(static_cast<i64>(valF)); std::memcpy(p, &v, 4); }
  else if (ek == 3) { *p = static_cast<u8>(static_cast<i64>(valF)); }
  else { float f = static_cast<float>(valF); std::memcpy(p, &f, 4); }
  return 0.0;
}

// 128-bit Hardware SIMD Kernels (SSE2 on x86-64, NEON on Apple Silicon ARM64)
// Every kernel enforces exact up-front fuel accounting AND strict arena bounds checking!
static bool simdCheckFuelAndRange(ExoCtx *ctx, i64 n, u64 off, u64 elemBytes) {
  if (n <= 0) return false;
  ctx->fuel -= n;
  if (ctx->fuel <= 0) { ctx->trapCode = TRAP_OUT_OF_FUEL; return false; }
  u64 bytes = static_cast<u64>(n) * elemBytes;
  if (off + bytes < off || off + bytes > static_cast<u64>(ctx->scratchCap)) {
    ctx->trapCode = TRAP_OUT_OF_BOUNDS;
    return false;
  }
  return true;
}

static double exo_h_simd_u8_max(ExoCtx *ctx, double offF, double, double lenF, double initAcc) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return initAcc;
  if (offF < 0 || !simdCheckFuelAndRange(ctx, n, static_cast<u64>(offF), 1)) return 0.0;
  if (std::isnan(initAcc)) return initAcc;
  const u8 *p = ctx->scratchBase + static_cast<u64>(offF);
  u8 best = 0;
  i64 i = 0;
#if defined(EXO_ARCH_X64)
  __m128i vmax = _mm_setzero_si128();
  for (; i + 16 <= n; i += 16) {
    __m128i v = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p + i));
    vmax = _mm_max_epu8(vmax, v);
  }
  alignas(16) u8 tmp[16];
  _mm_store_si128(reinterpret_cast<__m128i *>(tmp), vmax);
  for (int k = 0; k < 16; ++k) if (tmp[k] > best) best = tmp[k];
#elif defined(EXO_ARCH_A64)
  uint8x16_t vmax = vdupq_n_u8(0);
  for (; i + 16 <= n; i += 16) {
    uint8x16_t v = vld1q_u8(p + i);
    vmax = vmaxq_u8(vmax, v);
  }
  best = vmaxvq_u8(vmax);
#endif
  for (; i < n; ++i) if (p[i] > best) best = p[i];
  return exo_h_fmax(initAcc, static_cast<double>(best));
}

static double exo_h_simd_u8_sum(ExoCtx *ctx, double offF, double, double lenF, double initAcc) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return initAcc;
  if (offF < 0 || !simdCheckFuelAndRange(ctx, n, static_cast<u64>(offF), 1)) return 0.0;
  const u8 *p = ctx->scratchBase + static_cast<u64>(offF);
  u64 sum = 0;
  i64 i = 0;
#if defined(EXO_ARCH_X64)
  __m128i zero = _mm_setzero_si128();
  __m128i acc = _mm_setzero_si128();
  for (; i + 16 <= n; i += 16) {
    __m128i v = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p + i));
    acc = _mm_add_epi64(acc, _mm_sad_epu8(v, zero));
  }
  alignas(16) u64 tmp[2];
  _mm_store_si128(reinterpret_cast<__m128i *>(tmp), acc);
  sum = tmp[0] + tmp[1];
#elif defined(EXO_ARCH_A64)
  for (; i + 16 <= n; i += 16) {
    sum += static_cast<u64>(vaddlvq_u8(vld1q_u8(p + i)));
  }
#endif
  for (; i < n; ++i) sum += p[i];
  return initAcc + static_cast<double>(sum);
}

static double exo_h_simd_f64_sum(ExoCtx *ctx, double offF, double, double lenF, double initAcc) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return initAcc;
  if (offF < 0 || !simdCheckFuelAndRange(ctx, n, static_cast<u64>(offF), 8)) return 0.0;
  const double *p = reinterpret_cast<const double *>(ctx->scratchBase + static_cast<u64>(offF));
  double acc = initAcc;
  i64 i = 0;
#if defined(EXO_ARCH_X64)
  __m128d vsum0 = _mm_setzero_pd();
  __m128d vsum1 = _mm_setzero_pd();
  for (; i + 4 <= n; i += 4) {
    vsum0 = _mm_add_pd(vsum0, _mm_loadu_pd(p + i));
    vsum1 = _mm_add_pd(vsum1, _mm_loadu_pd(p + i + 2));
  }
  vsum0 = _mm_add_pd(vsum0, vsum1);
  alignas(16) double tmp[2];
  _mm_store_pd(tmp, vsum0);
  acc += tmp[0] + tmp[1];
#elif defined(EXO_ARCH_A64)
  float64x2_t vsum0 = vdupq_n_f64(0.0);
  float64x2_t vsum1 = vdupq_n_f64(0.0);
  for (; i + 4 <= n; i += 4) {
    vsum0 = vaddq_f64(vsum0, vld1q_f64(p + i));
    vsum1 = vaddq_f64(vsum1, vld1q_f64(p + i + 2));
  }
  acc += vaddvq_f64(vaddq_f64(vsum0, vsum1));
#endif
  for (; i < n; ++i) acc += p[i];
  return acc;
}

static double exo_h_simd_f64_dot(ExoCtx *ctx, double offAF, double offBF, double lenF, double initAcc) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return initAcc;
  if (offAF < 0 || offBF < 0) { ctx->trapCode = TRAP_OUT_OF_BOUNDS; return 0.0; }
  if (!simdCheckFuelAndRange(ctx, n, static_cast<u64>(offAF), 8)) return 0.0;
  u64 offB = static_cast<u64>(offBF);
  u64 bytes = static_cast<u64>(n) * 8;
  if (offB + bytes < offB || offB + bytes > static_cast<u64>(ctx->scratchCap)) {
    ctx->trapCode = TRAP_OUT_OF_BOUNDS;
    return 0.0;
  }
  const double *pa = reinterpret_cast<const double *>(ctx->scratchBase + static_cast<u64>(offAF));
  const double *pb = reinterpret_cast<const double *>(ctx->scratchBase + offB);
  double acc = initAcc;
  i64 i = 0;
#if defined(EXO_ARCH_X64)
  __m128d vsum0 = _mm_setzero_pd();
  __m128d vsum1 = _mm_setzero_pd();
  for (; i + 4 <= n; i += 4) {
    vsum0 = _mm_add_pd(vsum0, _mm_mul_pd(_mm_loadu_pd(pa + i), _mm_loadu_pd(pb + i)));
    vsum1 = _mm_add_pd(vsum1, _mm_mul_pd(_mm_loadu_pd(pa + i + 2), _mm_loadu_pd(pb + i + 2)));
  }
  vsum0 = _mm_add_pd(vsum0, vsum1);
  alignas(16) double tmp[2];
  _mm_store_pd(tmp, vsum0);
  acc += tmp[0] + tmp[1];
#elif defined(EXO_ARCH_A64)
  float64x2_t vsum0 = vdupq_n_f64(0.0);
  float64x2_t vsum1 = vdupq_n_f64(0.0);
  for (; i + 4 <= n; i += 4) {
    vsum0 = vfmaq_f64(vsum0, vld1q_f64(pa + i), vld1q_f64(pb + i));
    vsum1 = vfmaq_f64(vsum1, vld1q_f64(pa + i + 2), vld1q_f64(pb + i + 2));
  }
  acc += vaddvq_f64(vaddq_f64(vsum0, vsum1));
#endif
  for (; i < n; ++i) acc += pa[i] * pb[i];
  return acc;
}

static double exo_h_simd_u8_xor(ExoCtx *ctx, double offF, double maskF, double lenF, double) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return 0.0;
  if (offF < 0 || !simdCheckFuelAndRange(ctx, n, static_cast<u64>(offF), 1)) return 0.0;
  u8 *p = ctx->scratchBase + static_cast<u64>(offF);
  u8 m = static_cast<u8>(static_cast<i64>(maskF) & 255);
  i64 i = 0;
#if defined(EXO_ARCH_X64)
  __m128i vm = _mm_set1_epi8(static_cast<char>(m));
  for (; i + 16 <= n; i += 16) {
    __m128i v = _mm_loadu_si128(reinterpret_cast<const __m128i *>(p + i));
    _mm_storeu_si128(reinterpret_cast<__m128i *>(p + i), _mm_xor_si128(v, vm));
  }
#elif defined(EXO_ARCH_A64)
  uint8x16_t vm = vdupq_n_u8(m);
  for (; i + 16 <= n; i += 16) {
    vst1q_u8(p + i, veorq_u8(vld1q_u8(p + i), vm));
  }
#endif
  for (; i < n; ++i) p[i] ^= m;
  return 0.0;
}

// Vectorized 2-wide <1 ULP exp(x) helper for [-700, 700] (exact Cody-Waite + degree-13 Estrin)
static constexpr double EXO_INV_LN2 = 1.44269504088896340736;
static constexpr double EXO_LN2_HI  = 0x1.62e42fefa0000p-1; // 36-bit exact split: k * LN2_HI is exact!
static constexpr double EXO_LN2_LO  = 0x1.cf79abc9e3b3ap-40;

#if defined(EXO_ARCH_X64)
static inline __m128d simdExp2(__m128d x) {
  const __m128d invLn2 = _mm_set1_pd(EXO_INV_LN2);
  const __m128d magic  = _mm_set1_pd(6755399441055744.0); // 1.5 * 2^52 (SSE2 round-to-nearest)
  const __m128d ln2Hi  = _mm_set1_pd(EXO_LN2_HI);
  const __m128d ln2Lo  = _mm_set1_pd(EXO_LN2_LO);

  __m128d t = _mm_add_pd(_mm_mul_pd(x, invLn2), magic);
  __m128d k = _mm_sub_pd(t, magic);
  // Extract integer k from low 32 bits of magic-shifted double, bias by 1023, shift to exponent bits
  __m128i ki = _mm_castpd_si128(t);
  // Clear top 12 bits? Actually k fits in signed 11-bit int: (t_low32 + 1023) << 20 in high 32-bit word of each 64-bit lane!
  __m128i bias = _mm_set_epi32(0, 1023, 0, 1023);
  __m128i scale = _mm_slli_epi64(_mm_add_epi32(ki, bias), 52);

  __m128d r = _mm_sub_pd(_mm_sub_pd(x, _mm_mul_pd(k, ln2Hi)), _mm_mul_pd(k, ln2Lo));
  __m128d r2 = _mm_mul_pd(r, r);
  __m128d r4 = _mm_mul_pd(r2, r2);
  __m128d r8 = _mm_mul_pd(r4, r4);

  // Degree-13 Taylor polynomial evaluated via Estrin's scheme (low latency!)
  __m128d p01 = _mm_add_pd(_mm_set1_pd(1.0), r);
  __m128d p23 = _mm_add_pd(_mm_set1_pd(0.5), _mm_mul_pd(r, _mm_set1_pd(1.0 / 6.0)));
  __m128d p45 = _mm_add_pd(_mm_set1_pd(1.0 / 24.0), _mm_mul_pd(r, _mm_set1_pd(1.0 / 120.0)));
  __m128d p67 = _mm_add_pd(_mm_set1_pd(1.0 / 720.0), _mm_mul_pd(r, _mm_set1_pd(1.0 / 5040.0)));
  __m128d p89 = _mm_add_pd(_mm_set1_pd(1.0 / 40320.0), _mm_mul_pd(r, _mm_set1_pd(1.0 / 362880.0)));
  __m128d p10 = _mm_add_pd(_mm_set1_pd(1.0 / 3628800.0), _mm_mul_pd(r, _mm_set1_pd(1.0 / 39916800.0)));
  __m128d p12 = _mm_add_pd(_mm_set1_pd(1.0 / 479001600.0), _mm_mul_pd(r, _mm_set1_pd(1.0 / 6227020800.0)));

  __m128d q03 = _mm_add_pd(p01, _mm_mul_pd(r2, p23));
  __m128d q47 = _mm_add_pd(p45, _mm_mul_pd(r2, p67));
  __m128d q8b = _mm_add_pd(p89, _mm_mul_pd(r2, p10));
  __m128d q07 = _mm_add_pd(q03, _mm_mul_pd(r4, q47));
  __m128d q8d = _mm_add_pd(q8b, _mm_mul_pd(r4, p12));
  __m128d poly = _mm_add_pd(q07, _mm_mul_pd(r8, q8d));
  return _mm_mul_pd(poly, _mm_castsi128_pd(scale));
}

static inline __m128d simdLog2(__m128d p) {
  const __m128i vOff  = _mm_set1_epi64x(0x00095F619980C433LL);
  const __m128i vMask = _mm_set1_epi64x(0x000FFFFFFFFFFFFFLL);
  const __m128i vBase = _mm_set1_epi64x(0x3FE6A09E667F3BCDLL);
  const __m128d vOne  = _mm_set1_pd(1.0);
  const __m128d vTwo  = _mm_set1_pd(2.0);
  const __m128d ln2Hi = _mm_set1_pd(EXO_LN2_HI);
  const __m128d ln2Lo = _mm_set1_pd(EXO_LN2_LO);

  __m128i ua = _mm_add_epi64(_mm_castpd_si128(p), vOff);
  __m128i eInt = _mm_srli_epi64(ua, 52);
  // Convert 2 unsigned 11-bit exponents (0..2047) to f64 via OR with 2^52 magic (pure SSE2!)
  __m128i eBits = _mm_or_si128(eInt, _mm_set1_epi64x(0x4330000000000000LL));
  __m128d e = _mm_sub_pd(_mm_castsi128_pd(eBits), _mm_set1_pd(4503599627371519.0)); // 2^52 + 1023

  __m128d m = _mm_castsi128_pd(_mm_add_epi64(_mm_and_si128(ua, vMask), vBase));
  __m128d s = _mm_div_pd(_mm_sub_pd(m, vOne), _mm_add_pd(m, vOne));
  __m128d z = _mm_mul_pd(s, s);
  __m128d z2 = _mm_mul_pd(z, z);
  __m128d z4 = _mm_mul_pd(z2, z2);
  __m128d z8 = _mm_mul_pd(z4, z4);

  __m128d p01 = _mm_add_pd(vOne, _mm_mul_pd(z, _mm_set1_pd(1.0 / 3.0)));
  __m128d p23 = _mm_add_pd(_mm_set1_pd(1.0 / 5.0), _mm_mul_pd(z, _mm_set1_pd(1.0 / 7.0)));
  __m128d p45 = _mm_add_pd(_mm_set1_pd(1.0 / 9.0), _mm_mul_pd(z, _mm_set1_pd(1.0 / 11.0)));
  __m128d p67 = _mm_add_pd(_mm_set1_pd(1.0 / 13.0), _mm_mul_pd(z, _mm_set1_pd(1.0 / 15.0)));
  __m128d p89 = _mm_add_pd(_mm_set1_pd(1.0 / 17.0), _mm_mul_pd(z, _mm_set1_pd(1.0 / 19.0)));

  __m128d q03 = _mm_add_pd(p01, _mm_mul_pd(z2, p23));
  __m128d q47 = _mm_add_pd(p45, _mm_mul_pd(z2, p67));
  __m128d q07 = _mm_add_pd(q03, _mm_mul_pd(z4, q47));
  __m128d poly = _mm_add_pd(q07, _mm_mul_pd(z8, p89));
  __m128d lm = _mm_mul_pd(_mm_mul_pd(vTwo, s), poly);
  return _mm_add_pd(_mm_mul_pd(e, ln2Hi), _mm_add_pd(_mm_mul_pd(e, ln2Lo), lm));
}
#elif defined(EXO_ARCH_A64)
static inline float64x2_t simdExp2(float64x2_t x) {
  const float64x2_t invLn2 = vdupq_n_f64(EXO_INV_LN2);
  const float64x2_t ln2Hi  = vdupq_n_f64(EXO_LN2_HI);
  const float64x2_t ln2Lo  = vdupq_n_f64(EXO_LN2_LO);

  float64x2_t k = vrndnq_f64(vmulq_f64(x, invLn2));
  int64x2_t ki = vcvtq_s64_f64(k);
  uint64x2_t scale = vshlq_n_u64(vreinterpretq_u64_s64(vaddq_s64(ki, vdupq_n_s64(1023))), 52);

  float64x2_t r = vfmsq_f64(vfmsq_f64(x, k, ln2Hi), k, ln2Lo);
  float64x2_t r2 = vmulq_f64(r, r);
  float64x2_t r4 = vmulq_f64(r2, r2);
  float64x2_t r8 = vmulq_f64(r4, r4);

  float64x2_t p01 = vaddq_f64(vdupq_n_f64(1.0), r);
  float64x2_t p23 = vfmaq_f64(vdupq_n_f64(0.5), r, vdupq_n_f64(1.0 / 6.0));
  float64x2_t p45 = vfmaq_f64(vdupq_n_f64(1.0 / 24.0), r, vdupq_n_f64(1.0 / 120.0));
  float64x2_t p67 = vfmaq_f64(vdupq_n_f64(1.0 / 720.0), r, vdupq_n_f64(1.0 / 5040.0));
  float64x2_t p89 = vfmaq_f64(vdupq_n_f64(1.0 / 40320.0), r, vdupq_n_f64(1.0 / 362880.0));
  float64x2_t p10 = vfmaq_f64(vdupq_n_f64(1.0 / 3628800.0), r, vdupq_n_f64(1.0 / 39916800.0));
  float64x2_t p12 = vfmaq_f64(vdupq_n_f64(1.0 / 479001600.0), r, vdupq_n_f64(1.0 / 6227020800.0));

  float64x2_t q03 = vfmaq_f64(p01, r2, p23);
  float64x2_t q47 = vfmaq_f64(p45, r2, p67);
  float64x2_t q8b = vfmaq_f64(p89, r2, p10);
  float64x2_t q07 = vfmaq_f64(q03, r4, q47);
  float64x2_t q8d = vfmaq_f64(q8b, r4, p12);
  float64x2_t poly = vfmaq_f64(q07, r8, q8d);
  return vmulq_f64(poly, vreinterpretq_f64_u64(scale));
}

static inline float64x2_t simdLog2(float64x2_t p) {
  const uint64x2_t vOff  = vdupq_n_u64(0x00095F619980C433ULL);
  const uint64x2_t vMask = vdupq_n_u64(0x000FFFFFFFFFFFFFULL);
  const uint64x2_t vBase = vdupq_n_u64(0x3FE6A09E667F3BCDULL);
  const float64x2_t vOne  = vdupq_n_f64(1.0);
  const float64x2_t vTwo  = vdupq_n_f64(2.0);
  const float64x2_t ln2Hi = vdupq_n_f64(EXO_LN2_HI);
  const float64x2_t ln2Lo = vdupq_n_f64(EXO_LN2_LO);

  uint64x2_t ua = vaddq_u64(vreinterpretq_u64_f64(p), vOff);
  int64x2_t eInt = vsubq_s64(vreinterpretq_s64_u64(vshrq_n_u64(ua, 52)), vdupq_n_s64(1023));
  float64x2_t e = vcvtq_f64_s64(eInt);

  float64x2_t m = vreinterpretq_f64_u64(vaddq_u64(vandq_u64(ua, vMask), vBase));
  float64x2_t s = vdivq_f64(vsubq_f64(m, vOne), vaddq_f64(m, vOne));
  float64x2_t z = vmulq_f64(s, s);
  float64x2_t z2 = vmulq_f64(z, z);
  float64x2_t z4 = vmulq_f64(z2, z2);
  float64x2_t z8 = vmulq_f64(z4, z4);

  float64x2_t p01 = vfmaq_f64(vOne, z, vdupq_n_f64(1.0 / 3.0));
  float64x2_t p23 = vfmaq_f64(vdupq_n_f64(1.0 / 5.0), z, vdupq_n_f64(1.0 / 7.0));
  float64x2_t p45 = vfmaq_f64(vdupq_n_f64(1.0 / 9.0), z, vdupq_n_f64(1.0 / 11.0));
  float64x2_t p67 = vfmaq_f64(vdupq_n_f64(1.0 / 13.0), z, vdupq_n_f64(1.0 / 15.0));
  float64x2_t p89 = vfmaq_f64(vdupq_n_f64(1.0 / 17.0), z, vdupq_n_f64(1.0 / 19.0));

  float64x2_t q03 = vfmaq_f64(p01, z2, p23);
  float64x2_t q47 = vfmaq_f64(p45, z2, p67);
  float64x2_t q07 = vfmaq_f64(q03, z4, q47);
  float64x2_t poly = vfmaq_f64(q07, z8, p89);
  float64x2_t lm = vmulq_f64(vmulq_f64(vTwo, s), poly);
  return vfmaq_f64(vfmaq_f64(lm, e, ln2Lo), e, ln2Hi);
}
#endif

static double exo_h_simd_f64_exp_sub_max(ExoCtx *ctx, double offF, double maxV, double lenF, double initSum) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return initSum;
  if (offF < 0 || !simdCheckFuelAndRange(ctx, n, static_cast<u64>(offF), 8)) return 0.0;
  double *p = reinterpret_cast<double *>(ctx->scratchBase + static_cast<u64>(offF));
  double acc = initSum;
  i64 i = 0;
  if (std::isfinite(maxV)) {
#if defined(EXO_ARCH_X64)
    __m128d vmax = _mm_set1_pd(maxV);
    __m128d vsum0 = _mm_setzero_pd();
    __m128d vsum1 = _mm_setzero_pd();
    __m128d vLo = _mm_set1_pd(-700.0);
    __m128d vHi = _mm_set1_pd(700.0);
    for (; i + 4 <= n; i += 4) {
      __m128d x0 = _mm_sub_pd(_mm_loadu_pd(p + i), vmax);
      __m128d x1 = _mm_sub_pd(_mm_loadu_pd(p + i + 2), vmax);
      int ok0 = _mm_movemask_pd(_mm_and_pd(_mm_cmpge_pd(x0, vLo), _mm_cmple_pd(x0, vHi)));
      int ok1 = _mm_movemask_pd(_mm_and_pd(_mm_cmpge_pd(x1, vLo), _mm_cmple_pd(x1, vHi)));
      if (ok0 == 3 && ok1 == 3) {
        __m128d e0 = simdExp2(x0);
        __m128d e1 = simdExp2(x1);
        _mm_storeu_pd(p + i, e0);
        _mm_storeu_pd(p + i + 2, e1);
        vsum0 = _mm_add_pd(vsum0, e0);
        vsum1 = _mm_add_pd(vsum1, e1);
      } else {
        for (i64 k = i; k < i + 4; ++k) {
          double e = std::exp(p[k] - maxV);
          p[k] = e;
          acc += e;
        }
      }
    }
    alignas(16) double tmp[2];
    _mm_store_pd(tmp, _mm_add_pd(vsum0, vsum1));
    acc += tmp[0] + tmp[1];
#elif defined(EXO_ARCH_A64)
    float64x2_t vmax = vdupq_n_f64(maxV);
    float64x2_t vsum0 = vdupq_n_f64(0.0);
    float64x2_t vsum1 = vdupq_n_f64(0.0);
    float64x2_t vLo = vdupq_n_f64(-700.0);
    float64x2_t vHi = vdupq_n_f64(700.0);
    for (; i + 4 <= n; i += 4) {
      float64x2_t x0 = vsubq_f64(vld1q_f64(p + i), vmax);
      float64x2_t x1 = vsubq_f64(vld1q_f64(p + i + 2), vmax);
      uint64x2_t m0 = vandq_u64(vcgeq_f64(x0, vLo), vcleq_f64(x0, vHi));
      uint64x2_t m1 = vandq_u64(vcgeq_f64(x1, vLo), vcleq_f64(x1, vHi));
      uint64x2_t mAll = vandq_u64(m0, m1);
      if ((vgetq_lane_u64(mAll, 0) & vgetq_lane_u64(mAll, 1)) == ~0ULL) {
        float64x2_t e0 = simdExp2(x0);
        float64x2_t e1 = simdExp2(x1);
        vst1q_f64(p + i, e0);
        vst1q_f64(p + i + 2, e1);
        vsum0 = vaddq_f64(vsum0, e0);
        vsum1 = vaddq_f64(vsum1, e1);
      } else {
        for (i64 k = i; k < i + 4; ++k) {
          double e = std::exp(p[k] - maxV);
          p[k] = e;
          acc += e;
        }
      }
    }
    acc += vaddvq_f64(vaddq_f64(vsum0, vsum1));
#endif
  }
  for (; i < n; ++i) {
    double e = std::exp(p[i] - maxV);
    p[i] = e;
    acc += e;
  }
  return acc;
}

static double exo_h_simd_f64_entropy(ExoCtx *ctx, double offF, double sumV, double lenF, double initEnt) {
  i64 n = static_cast<i64>(lenF);
  if (n <= 0) return initEnt;
  if (offF < 0 || !simdCheckFuelAndRange(ctx, n, static_cast<u64>(offF), 8)) return 0.0;
  const double *a = reinterpret_cast<const double *>(ctx->scratchBase + static_cast<u64>(offF));
  double ent = initEnt;
  i64 i = 0;
  if (sumV > 0.0 && std::isfinite(sumV)) {
    const double invSum = 1.0 / sumV;
#if defined(EXO_ARCH_X64)
    __m128d vInvSum = _mm_set1_pd(invSum);
    __m128d vMinNorm = _mm_set1_pd(2.2250738585072014e-308);
    __m128d vMaxFin  = _mm_set1_pd(1.7976931348623157e+308);
    __m128d vacc0 = _mm_setzero_pd();
    __m128d vacc1 = _mm_setzero_pd();
    for (; i + 4 <= n; i += 4) {
      __m128d p0 = _mm_mul_pd(_mm_loadu_pd(a + i), vInvSum);
      __m128d p1 = _mm_mul_pd(_mm_loadu_pd(a + i + 2), vInvSum);
      int ok0 = _mm_movemask_pd(_mm_and_pd(_mm_cmpge_pd(p0, vMinNorm), _mm_cmple_pd(p0, vMaxFin)));
      int ok1 = _mm_movemask_pd(_mm_and_pd(_mm_cmpge_pd(p1, vMinNorm), _mm_cmple_pd(p1, vMaxFin)));
      if (ok0 == 3 && ok1 == 3) {
        vacc0 = _mm_add_pd(vacc0, _mm_mul_pd(p0, simdLog2(p0)));
        vacc1 = _mm_add_pd(vacc1, _mm_mul_pd(p1, simdLog2(p1)));
      } else {
        for (i64 k = i; k < i + 4; ++k) {
          double pv = a[k] / sumV;
          ent -= pv * std::log(pv);
        }
      }
    }
    alignas(16) double tmp[2];
    _mm_store_pd(tmp, _mm_add_pd(vacc0, vacc1));
    ent -= (tmp[0] + tmp[1]);
#elif defined(EXO_ARCH_A64)
    float64x2_t vInvSum = vdupq_n_f64(invSum);
    float64x2_t vMinNorm = vdupq_n_f64(2.2250738585072014e-308);
    float64x2_t vMaxFin  = vdupq_n_f64(1.7976931348623157e+308);
    float64x2_t vacc0 = vdupq_n_f64(0.0);
    float64x2_t vacc1 = vdupq_n_f64(0.0);
    for (; i + 4 <= n; i += 4) {
      float64x2_t p0 = vmulq_f64(vld1q_f64(a + i), vInvSum);
      float64x2_t p1 = vmulq_f64(vld1q_f64(a + i + 2), vInvSum);
      uint64x2_t m0 = vandq_u64(vcgeq_f64(p0, vMinNorm), vcleq_f64(p0, vMaxFin));
      uint64x2_t m1 = vandq_u64(vcgeq_f64(p1, vMinNorm), vcleq_f64(p1, vMaxFin));
      uint64x2_t mAll = vandq_u64(m0, m1);
      if ((vgetq_lane_u64(mAll, 0) & vgetq_lane_u64(mAll, 1)) == ~0ULL) {
        vacc0 = vfmaq_f64(vacc0, p0, simdLog2(p0));
        vacc1 = vfmaq_f64(vacc1, p1, simdLog2(p1));
      } else {
        for (i64 k = i; k < i + 4; ++k) {
          double pv = a[k] / sumV;
          ent -= pv * std::log(pv);
        }
      }
    }
    ent -= vaddvq_f64(vaddq_f64(vacc0, vacc1));
#endif
  }
  for (; i < n; ++i) {
    double pv = a[i] / sumV;
    ent -= pv * std::log(pv);
  }
  return ent;
}
} // extern "C"

enum HelperId : u32 {
  H_FREM = 0, H_FMIN, H_FMAX, H_ROUND, H_HYPOT, H_SIGN, H_CLZ32,
  H_EXP, H_EXP2, H_LOG, H_LOG2, H_LOG10, H_SIN, H_COS, H_TAN, H_TANH,
  H_POW, H_ATAN2, H_IS_INT, H_IS_SAFE_INT, H_ARR_ZERO,
  H_DYN_LOAD, H_DYN_STORE,
  H_SIMD_U8_MAX, H_SIMD_U8_SUM, H_SIMD_F64_SUM, H_SIMD_F64_DOT, H_SIMD_U8_XOR,
  H_SIMD_F64_EXP_SUB_MAX, H_SIMD_F64_ENTROPY,
  H_COUNT
};

struct HelperEntry {
  const char *name;
  void *addr;
  u8 arity;
  bool takesCtx;
};

static const HelperEntry HELPER_TABLE[H_COUNT] = {
  {"exo_h_frem",        reinterpret_cast<void *>(&exo_h_frem),        2, false},
  {"exo_h_fmin",        reinterpret_cast<void *>(&exo_h_fmin),        2, false},
  {"exo_h_fmax",        reinterpret_cast<void *>(&exo_h_fmax),        2, false},
  {"exo_h_round",       reinterpret_cast<void *>(&exo_h_round),       1, false},
  {"exo_h_hypot",       reinterpret_cast<void *>(&exo_h_hypot),       2, false},
  {"exo_h_sign",        reinterpret_cast<void *>(&exo_h_sign),        1, false},
  {"exo_h_clz32",       reinterpret_cast<void *>(&exo_h_clz32),       1, false},
  {"exo_h_exp",         reinterpret_cast<void *>(&exo_h_exp),         1, false},
  {"exo_h_exp2",        reinterpret_cast<void *>(&exo_h_exp2),        1, false},
  {"exo_h_log",         reinterpret_cast<void *>(&exo_h_log),         1, false},
  {"exo_h_log2",        reinterpret_cast<void *>(&exo_h_log2),        1, false},
  {"exo_h_log10",       reinterpret_cast<void *>(&exo_h_log10),       1, false},
  {"exo_h_sin",         reinterpret_cast<void *>(&exo_h_sin),         1, false},
  {"exo_h_cos",         reinterpret_cast<void *>(&exo_h_cos),         1, false},
  {"exo_h_tan",         reinterpret_cast<void *>(&exo_h_tan),         1, false},
  {"exo_h_tanh",        reinterpret_cast<void *>(&exo_h_tanh),        1, false},
  {"exo_h_pow",         reinterpret_cast<void *>(&exo_h_pow),         2, false},
  {"exo_h_atan2",       reinterpret_cast<void *>(&exo_h_atan2),       2, false},
  {"exo_h_is_int",      reinterpret_cast<void *>(&exo_h_is_int),      1, false},
  {"exo_h_is_safe_int", reinterpret_cast<void *>(&exo_h_is_safe_int), 1, false},
  {"exo_h_arr_zero",    reinterpret_cast<void *>(&exo_h_arr_zero),    3, true},
  {"exo_h_dyn_load",    reinterpret_cast<void *>(&exo_h_dyn_load),    4, true},
  {"exo_h_dyn_store",   reinterpret_cast<void *>(&exo_h_dyn_store),   5, true},
  {"exo_h_simd_u8_max", reinterpret_cast<void *>(&exo_h_simd_u8_max), 5, true},
  {"exo_h_simd_u8_sum", reinterpret_cast<void *>(&exo_h_simd_u8_sum), 5, true},
  {"exo_h_simd_f64_sum",reinterpret_cast<void *>(&exo_h_simd_f64_sum),5, true},
  {"exo_h_simd_f64_dot",reinterpret_cast<void *>(&exo_h_simd_f64_dot),5, true},
  {"exo_h_simd_u8_xor", reinterpret_cast<void *>(&exo_h_simd_u8_xor), 5, true},
  {"exo_h_simd_f64_exp_sub_max", reinterpret_cast<void *>(&exo_h_simd_f64_exp_sub_max), 5, true},
  {"exo_h_simd_f64_entropy",     reinterpret_cast<void *>(&exo_h_simd_f64_entropy),     5, true},
};

static void *resolveHelperSymbol(std::string_view name) {
  if (!name.empty() && name[0] == '_') name.remove_prefix(1);
  for (u32 i = 0; i < H_COUNT; ++i) {
    if (name == HELPER_TABLE[i].name) return HELPER_TABLE[i].addr;
  }
  return nullptr;
}

// ============================================================================
// 3. EXO1 Binary IR Opcodes & Raw Decoded Representation
// ============================================================================
enum RawOp : u8 {
  ROP_CONST_F64 = 1,
  ROP_LOCAL_GET = 2,
  ROP_LOCAL_SET = 3,
  ROP_FADD = 4,
  ROP_FSUB = 5,
  ROP_FMUL = 6,
  ROP_FDIV = 7,
  ROP_FREM = 8,
  ROP_FNEG = 9,
  ROP_FCMP = 10,
  ROP_BIT_BIN = 11,
  ROP_BIT_NOT = 12,
  ROP_LNOT = 13,
  ROP_MATH1 = 14,
  ROP_MATH2 = 15,
  ROP_ARR_LOAD = 16,
  ROP_ARR_STORE = 17,
  ROP_ARR_ZERO = 18,
  ROP_CALL_FN = 19,
  ROP_FUEL_CHECK = 20,
  ROP_BR = 21,
  ROP_CONDBR = 22,
  ROP_RET = 23,
  ROP_DYN_ARR_LOAD = 24,
  ROP_DYN_ARR_STORE = 25,
  ROP_SIMD_KERNEL = 26,
  ROP_ARR_LOAD_INBOUNDS = 27,
  ROP_ARR_STORE_INBOUNDS = 28,
  ROP_FUEL_CHECK_DYN = 29,
};

struct RawInst {
  u8 op;
  u8 aux;
  u16 u16a;
  u32 a;
  u32 b;
  u32 c;
};

struct RawBlock {
  u32 start;
  u32 end;
};

struct RawFunc {
  std::string name;
  u16 paramCount = 0;
  u16 localCount = 0;
  std::vector<RawBlock> blocks;
  std::vector<RawInst> insts;
  std::vector<u32> extra;
};

struct RawModule {
  i32 mainFnIdx = -1;
  u32 staticMemBytes = 0;
  std::vector<RawFunc> funcs;
};

struct BinReader {
  const u8 *p;
  size_t len;
  size_t pos = 0;
  bool ok = true;

  u8 rU8() {
    if (pos + 1 > len) { ok = false; return 0; }
    return p[pos++];
  }
  u16 rU16() {
    if (pos + 2 > len) { ok = false; return 0; }
    u16 v = static_cast<u16>(p[pos]) | (static_cast<u16>(p[pos + 1]) << 8);
    pos += 2;
    return v;
  }
  u32 rU32() {
    if (pos + 4 > len) { ok = false; return 0; }
    u32 v = static_cast<u32>(p[pos]) |
            (static_cast<u32>(p[pos + 1]) << 8) |
            (static_cast<u32>(p[pos + 2]) << 16) |
            (static_cast<u32>(p[pos + 3]) << 24);
    pos += 4;
    return v;
  }
};

static bool decodeExo1(const u8 *data, size_t len, RawModule &mod, std::string &err) {
  BinReader rd{data, len, 0, true};
  if (len < 12 || data[0] != 'E' || data[1] != 'X' || data[2] != 'O' || data[3] != '1') {
    err = "Invalid EXO1 magic header";
    return false;
  }
  rd.pos = 4;
  u16 fnCount = rd.rU16();
  i16 mainIdx = static_cast<i16>(rd.rU16());
  mod.staticMemBytes = rd.rU32();
  if (!rd.ok || fnCount > 4096) {
    err = "Invalid EXO1 module header";
    return false;
  }
  if (mainIdx < -1 || mainIdx >= static_cast<i32>(fnCount)) {
    err = "Invalid EXO1 mainFnIdx";
    return false;
  }
  mod.mainFnIdx = mainIdx;
  mod.funcs.resize(fnCount);

  for (u16 fi = 0; fi < fnCount; ++fi) {
    auto &fn = mod.funcs[fi];
    u16 nLen = rd.rU16();
    if (!rd.ok || rd.pos + nLen > len || nLen > 256) {
      err = "Invalid function name length";
      return false;
    }
    fn.name.assign(reinterpret_cast<const char *>(data + rd.pos), nLen);
    rd.pos += nLen;
    fn.paramCount = rd.rU16();
    fn.localCount = rd.rU16();
    if (!rd.ok || fn.paramCount > 8 || fn.localCount < fn.paramCount || fn.localCount > 4096) {
      err = "Invalid param/local counts";
      return false;
    }
    u32 nBb = rd.rU32();
    if (!rd.ok || nBb == 0 || nBb > 65536) {
      err = "Invalid block count";
      return false;
    }
    fn.blocks.resize(nBb);
    for (u32 b = 0; b < nBb; ++b) {
      fn.blocks[b].start = rd.rU32();
      fn.blocks[b].end = rd.rU32();
    }
    u32 nInst = rd.rU32();
    if (!rd.ok || nInst > 262144) {
      err = "Invalid instruction count";
      return false;
    }
    for (u32 b = 0; b < nBb; ++b) {
      if (fn.blocks[b].start > fn.blocks[b].end || fn.blocks[b].end > nInst) {
        err = "Block range out of bounds";
        return false;
      }
    }
    fn.insts.resize(nInst);
    for (u32 i = 0; i < nInst; ++i) {
      auto &ins = fn.insts[i];
      ins.op = rd.rU8();
      ins.aux = rd.rU8();
      ins.u16a = rd.rU16();
      ins.a = rd.rU32();
      ins.b = rd.rU32();
      ins.c = rd.rU32();
    }
    u32 nExtra = rd.rU32();
    if (!rd.ok || nExtra > 262144) {
      err = "Invalid extra operand count";
      return false;
    }
    fn.extra.resize(nExtra);
    for (u32 i = 0; i < nExtra; ++i) {
      fn.extra[i] = rd.rU32();
    }
    if (!rd.ok) {
      err = "Truncated EXO1 stream";
      return false;
    }
  }
  return true;
}

// ============================================================================
// 4. Lowered SSA IR (`ExoSSA`) — Direct TPDE IRAdaptor Target!
//    Contains explicit PHI nodes (from Braun SSA), hidden `ctx` arg 0 (GP_BANK),
//    baked-in safety guard instructions & trap exit block, and extern helper decls.
// ============================================================================
enum SsaOp : u8 {
  SOP_ARG = 0,
  SOP_PHI,
  SOP_CONST_F64,
  SOP_FADD,
  SOP_FSUB,
  SOP_FMUL,
  SOP_FDIV,
  SOP_FREM_HW,    // inline hardware fmod (zero C calls on normal range!)
  SOP_FNEG,
  SOP_FCMP,       // aux: 0=EQ,1=NE,2=LT,3=LE,4=GT,5=GE -> f64 (1.0/0.0)
  SOP_BIT_BIN,    // aux: 0=AND,1=OR,2=XOR,3=SHL,4=SHR,5=USHR,6=IMUL -> f64
  SOP_BIT_NOT,    // -> f64
  SOP_LNOT,       // -> f64
  SOP_MATH1_HW,   // aux: 0=abs,1=sqrt,2=floor,3=ceil,4=trunc,5=round,8=fround,18=isNaN,19=isFinite -> f64
  SOP_FMINMAX_HW, // aux: 0=min,1=max -> f64 (IEEE-754-2019 exact, inline HW!)
  SOP_HYPOT_HW,   // ops=[a, b] -> f64 (zero-divide fast path + overflow-safe inline HW!)
  SOP_ARR_LOAD,   // aux: elemKind(1..4), imm0=baseOff, imm1=elemLen, ops=[ctx, idxF64] -> f64
  SOP_ARR_STORE,  // aux: elemKind(1..4), imm0=baseOff, imm1=elemLen, ops=[ctx, idxF64, valF64] -> void
  SOP_ARR_LOAD_INBOUNDS,  // proven 0 <= idx < elemLen (BCE), statically verified <= maxMemBytes
  SOP_ARR_STORE_INBOUNDS, // proven 0 <= idx < elemLen (BCE), statically verified <= maxMemBytes
  SOP_SCRATCH_BASE,       // imm0=baseOff, ops=[ctx] -> i64 (ctx->scratchBase + baseOff)
  SOP_CONST_I64,          // aux=1 fixed, imm0|imm1<<32 -> i64
  SOP_I64_ADDI,           // imm0=delta (u32), ops=[a] -> i64
  SOP_I64_ADD,            // ops=[a, b] -> i64
  SOP_I64_SUB,            // ops=[a, b] -> i64
  SOP_I64_MUL,            // ops=[a, b] -> i64
  SOP_CONDBR_I64_LT,      // ops=[lhsI64, rhsI64], imm0=trueBb, imm1=falseBb -> terminator
  SOP_CALL,       // funcIdx=imm0, ops=[args...] -> f64
  SOP_SET_TRAP,       // imm0=trapCode, ops=[ctx] -> void
  SOP_EPILOGUE_POP,   // ops=[ctx] -> void
  SOP_DEPTH_BR,       // ops=[ctx], imm0=trapStackBb, imm1=nextBb -> terminator
  SOP_FUEL_BR,        // aux=cost, ops=[ctx], imm0=trapFuelBb, imm1=contBb -> terminator
  SOP_FUEL_DYN_BR,    // ops=[ctx, tripsF64], imm0=trapFuelBb, imm1=contBb -> terminator
  SOP_CHECK_TRAP_BR,  // ops=[ctx], imm0=trapBb, imm1=contBb -> terminator
  SOP_BR,             // imm0=targetBb -> terminator
  SOP_CONDBR_F64,     // ops=[condF64], imm0=trueBb, imm1=falseBb -> terminator
  SOP_CONDBR_FCMP,    // aux=cc(0..5), ops=[lhsF64, rhsF64], imm0=trueBb, imm1=falseBb -> terminator
  SOP_RET,            // ops=[retF64] -> terminator
};

static bool ssaOpHasResult(SsaOp op) {
  switch (op) {
  case SOP_ARR_STORE:
  case SOP_ARR_STORE_INBOUNDS:
  case SOP_SET_TRAP:
  case SOP_EPILOGUE_POP:
  case SOP_DEPTH_BR:
  case SOP_FUEL_BR:
  case SOP_FUEL_DYN_BR:
  case SOP_CHECK_TRAP_BR:
  case SOP_BR:
  case SOP_CONDBR_F64:
  case SOP_CONDBR_FCMP:
  case SOP_CONDBR_I64_LT:
  case SOP_RET:
    return false;
  default:
    return true;
  }
}

static bool ssaOpIsI64(SsaOp op, u8 aux) {
  return (op == SOP_ARG && aux == 1) || (op == SOP_PHI && aux == 1) ||
         op == SOP_SCRATCH_BASE || op == SOP_CONST_I64 ||
         op == SOP_I64_ADDI || op == SOP_I64_ADD || op == SOP_I64_SUB || op == SOP_I64_MUL;
}

static bool ssaOpIsTerm(SsaOp op) {
  return op == SOP_DEPTH_BR || op == SOP_FUEL_BR || op == SOP_FUEL_DYN_BR ||
         op == SOP_CHECK_TRAP_BR || op == SOP_BR || op == SOP_CONDBR_F64 ||
         op == SOP_CONDBR_FCMP || op == SOP_CONDBR_I64_LT || op == SOP_RET;
}

static bool ssaOpIsTwoWayBr(SsaOp op) {
  return op == SOP_DEPTH_BR || op == SOP_FUEL_BR || op == SOP_FUEL_DYN_BR ||
         op == SOP_CHECK_TRAP_BR || op == SOP_CONDBR_F64 || op == SOP_CONDBR_FCMP ||
         op == SOP_CONDBR_I64_LT;
}

struct SsaVal {
  SsaOp op = SOP_CONST_F64;
  u8 aux = 0;
  bool isI64 = false;
  u32 opBegin = 0;
  u32 opCount = 0;
  u32 imm0 = 0;
  u32 imm1 = 0;
};

struct SsaBlock {
  u32 phiBegin = 0;
  u32 phiEnd = 0;
  u32 instBegin = 0;
  u32 instEnd = 0;
  u32 succBegin = 0;
  u32 succEnd = 0;
  u32 blockInfo = 0;
  u32 blockInfo2 = 0;
};

struct SsaFunc {
  std::string name;
  bool declaration = false;
  bool hasCall = false;
  u32 argBegin = 0;
  u32 argEnd = 0;
  u32 blockBegin = 0;
  u32 blockEnd = 0;
};

struct ExoSSA {
  std::vector<SsaFunc> functions;
  std::vector<SsaBlock> blocks;
  std::vector<SsaVal> values;
  std::vector<u32> operands;
  i32 mainFnIdx = -1;
  u32 staticMemBytes = 0;
};

// ============================================================================
// 5. Lowering RawModule -> ExoSSA (Safety Guards + Braun SSA mem2reg!)
// ============================================================================
static bool buildExoSsa(const RawModule &raw, u32 maxMemBytes, ExoSSA &ssa, std::string &err) {
  if (raw.staticMemBytes > maxMemBytes) {
    err = "Static TypedArray allocation exceeds --max-mem cap";
    return false;
  }
  ssa.mainFnIdx = raw.mainFnIdx;
  ssa.staticMemBytes = raw.staticMemBytes;
  const u32 nUserFns = static_cast<u32>(raw.funcs.size());
  ssa.functions.resize(nUserFns + H_COUNT);

  // Reserve helper extern declarations at indices [nUserFns .. nUserFns + H_COUNT - 1]
  for (u32 hi = 0; hi < H_COUNT; ++hi) {
    auto &hf = ssa.functions[nUserFns + hi];
    hf.name = HELPER_TABLE[hi].name;
    hf.declaration = true;
    hf.hasCall = false;
  }

  for (u32 fi = 0; fi < nUserFns; ++fi) {
    const auto &rf = raw.funcs[fi];
    auto &sf = ssa.functions[fi];
    sf.name = rf.name;
    sf.declaration = false;
    sf.hasCall = false;

    const u32 nOrigBb = static_cast<u32>(rf.blocks.size());
    const u32 nSlots = rf.localCount;

    // ------------------------------------------------------------------
    // Step 5a: Expand raw blocks into flat CFG with safety-guard blocks:
    //   - bb 0: prologue guard -> condbr(trap, bbTrap, bbBody0)
    //   - bb 1: shared bbTrap -> epilogue_pop(ctx), ret 0.0
    //   - bb 2..2+nOrigBb-1: original blocks (each FUEL_CHECK and CALL_FN
    //     splits the current block into a continuation block on the fly!)
    // ------------------------------------------------------------------
    struct TmpInst {
      SsaOp op;
      u8 aux = 0;
      bool isI64 = false;
      u32 imm0 = 0;
      u32 imm1 = 0;
      std::vector<u32> ops;
      u32 tmpValId = ~0u; // index in tmpVals
    };
    struct TmpBlock {
      std::vector<u32> preds;
      std::vector<u32> succs;
      std::vector<u32> phiIds; // tmpValIds of phis
      std::vector<TmpInst> insts;
      bool terminated = false;
    };

    // Temp SSA value table (local to this function)
    struct TmpVal {
      SsaOp op = SOP_CONST_F64;
      u8 aux = 0;
      bool isI64 = false;
      u32 imm0 = 0;
      u32 imm1 = 0;
      std::vector<u32> ops;      // for non-phi: operands; for phi: incoming vals
      std::vector<u32> phiBbs;   // for phi: incoming block indices
      u32 replaceWith = ~0u;     // trivial-phi forwarding
    };

    std::vector<TmpVal> tvals;
    tvals.reserve(rf.insts.size() * 2 + 32);
    auto addVal = [&](SsaOp op, u8 aux, bool isI64, u32 imm0, u32 imm1, std::vector<u32> ops) -> u32 {
      u32 id = static_cast<u32>(tvals.size());
      tvals.push_back(TmpVal{op, aux, isI64, imm0, imm1, std::move(ops), {}, ~0u});
      return id;
    };

    // Args: arg 0 = ctx (i64), arg 1..paramCount = f64 user params
    u32 ctxVal = addVal(SOP_ARG, 1, true, 0, 0, {});
    std::vector<u32> paramVals(rf.paramCount);
    for (u16 p = 0; p < rf.paramCount; ++p) {
      paramVals[p] = addVal(SOP_ARG, 0, false, p + 1, 0, {});
    }

    // Reserve blocks: 0 = prologueFuel, 1 = trapNoPop, 2 = trapFuel, 3 = trapPop, 4 = trapStackPop, 5.. = raw blocks
    // Note: Recursion depth++ / depth-- is emitted ONLY around user call-sites (per raw block),
    // so leaf functions and recursive base cases (e.g. fib(0), fib(1)) pay ZERO depth overhead!
    std::vector<TmpBlock> bbs(5 + nOrigBb);
    const u32 BB_PROLOGUE = 0;
    const u32 BB_TRAP = 1;
    const u32 BB_TRAP_FUEL = 2;
    const u32 BB_TRAP_POP = 3;
    const u32 BB_TRAP_STACK_POP = 4;
    auto mapOrigBb = [](u32 b) -> u32 { return 5 + b; };

    auto emitToBb = [&](u32 bb, SsaOp op, u8 aux, u32 imm0, u32 imm1, std::vector<u32> ops) -> u32 {
      bool is64 = ssaOpIsI64(op, aux);
      u32 vid = ~0u;
      if (ssaOpHasResult(op)) {
        vid = addVal(op, aux, is64, imm0, imm1, ops);
      }
      bbs[bb].insts.push_back(TmpInst{op, aux, is64, imm0, imm1, std::move(ops), vid});
      if (ssaOpIsTerm(op)) {
        bbs[bb].terminated = true;
      }
      return vid;
    };

    // Prologue: single fuel check -> entry body (zero taken branches on hot path!)
    u32 zeroConst = emitToBb(BB_PROLOGUE, SOP_CONST_F64, 0, 0, 0, {});
    emitToBb(BB_PROLOGUE, SOP_FUEL_BR, 1, BB_TRAP_FUEL, mapOrigBb(0), {ctxVal});

    // Shared Trap block 1 (non-call trap propagation, e.g. SIMD kernel): return 0.0
    u32 trapZero = emitToBb(BB_TRAP, SOP_CONST_F64, 0, 0, 0, {});
    emitToBb(BB_TRAP, SOP_RET, 0, 0, 0, {trapZero});

    // Shared Fuel Trap block 2: set TRAP_OUT_OF_FUEL & return 0.0
    emitToBb(BB_TRAP_FUEL, SOP_SET_TRAP, 0, TRAP_OUT_OF_FUEL, 0, {ctxVal});
    u32 trapZeroF = emitToBb(BB_TRAP_FUEL, SOP_CONST_F64, 0, 0, 0, {});
    emitToBb(BB_TRAP_FUEL, SOP_RET, 0, 0, 0, {trapZeroF});

    // Shared Call-Site Trap block 3 (callee trap propagation): pop depth & return 0.0
    emitToBb(BB_TRAP_POP, SOP_EPILOGUE_POP, 0, 0, 0, {ctxVal});
    u32 trapZeroP = emitToBb(BB_TRAP_POP, SOP_CONST_F64, 0, 0, 0, {});
    emitToBb(BB_TRAP_POP, SOP_RET, 0, 0, 0, {trapZeroP});

    // Shared Stack Trap block 4: set TRAP_STACK_OVERFLOW, pop depth & return 0.0
    emitToBb(BB_TRAP_STACK_POP, SOP_SET_TRAP, 0, TRAP_STACK_OVERFLOW, 0, {ctxVal});
    emitToBb(BB_TRAP_STACK_POP, SOP_EPILOGUE_POP, 0, 0, 0, {ctxVal});
    u32 trapZeroS = emitToBb(BB_TRAP_STACK_POP, SOP_CONST_F64, 0, 0, 0, {});
    emitToBb(BB_TRAP_STACK_POP, SOP_RET, 0, 0, 0, {trapZeroS});

    // Braun SSA state: per-(slot, bb) current def
    std::vector<std::unordered_map<u32, u32>> curDef(nSlots);
    // In BB_PROLOGUE, params hold paramVals[p], other locals hold zeroConst
    for (u32 s = 0; s < nSlots; ++s) {
      curDef[s][BB_PROLOGUE] = (s < rf.paramCount) ? paramVals[s] : zeroConst;
    }

    // Track raw-block -> final-exit-block mapping isn't needed for preds because
    // we record edges dynamically after emitting all instructions, then resolve
    // LOCAL_GET via iterative Braun SSA!
    // Actually: even cleaner! Do 2 tiny passes:
    //   Pass 1: Lower all raw instructions into TmpBlocks (leaving SOP_LOCAL_GET / SOP_LOCAL_SET markers).
    //   Pass 2: Compute exact `preds`/`succs` + RPO reachability, then run Braun SSA to replace all LOCAL_GET/SET with PHIs!
    struct SlotAccess {
      bool isSet;
      u16 slot;
      u32 bb;
      u32 instIdx;
      u32 valId; // for GET: placeholder vid; for SET: rhs vid
    };
    // We'll use a placeholder op (SOP_PHI with aux=255) for LOCAL_GET and store rhs directly for LOCAL_SET.
    constexpr u8 MARK_LOCAL_GET = 254;
    constexpr u8 MARK_LOCAL_SET = 255;

    std::vector<u32> rawValMap(rf.insts.size(), zeroConst);

    for (u32 ob = 0; ob < nOrigBb; ++ob) {
      u32 curBb = mapOrigBb(ob);
      const u32 st = rf.blocks[ob].start;
      const u32 en = rf.blocks[ob].end;
      bool depthActive = false;
      auto flushDepth = [&]() {
        if (depthActive) {
          emitToBb(curBb, SOP_EPILOGUE_POP, 0, 0, 0, {ctxVal});
          depthActive = false;
        }
      };

      for (u32 ri = st; ri < en; ++ri) {
        if (bbs[curBb].terminated) break;
        const auto &ins = rf.insts[ri];
        auto getR = [&](u32 id) -> u32 {
          return (id < rawValMap.size()) ? rawValMap[id] : zeroConst;
        };

        switch (ins.op) {
        case ROP_CONST_F64:
          rawValMap[ri] = emitToBb(curBb, SOP_CONST_F64, 0, ins.a, ins.b, {});
          break;
        case ROP_LOCAL_GET:
          if (ins.u16a >= nSlots) { err = "LOCAL_GET slot OOB"; return false; }
          rawValMap[ri] = emitToBb(curBb, SOP_PHI, MARK_LOCAL_GET, ins.u16a, 0, {});
          break;
        case ROP_LOCAL_SET:
          if (ins.u16a >= nSlots) { err = "LOCAL_SET slot OOB"; return false; }
          // Store as a non-result marker instruction in bbs[curBb]
          bbs[curBb].insts.push_back(TmpInst{SOP_PHI, MARK_LOCAL_SET, false, ins.u16a, 0, {getR(ins.a)}, ~0u});
          break;
        case ROP_FADD:
          rawValMap[ri] = emitToBb(curBb, SOP_FADD, 0, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_FSUB:
          rawValMap[ri] = emitToBb(curBb, SOP_FSUB, 0, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_FMUL:
          rawValMap[ri] = emitToBb(curBb, SOP_FMUL, 0, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_FDIV:
          rawValMap[ri] = emitToBb(curBb, SOP_FDIV, 0, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_FREM:
          rawValMap[ri] = emitToBb(curBb, SOP_FREM_HW, 0, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_FNEG:
          rawValMap[ri] = emitToBb(curBb, SOP_FNEG, 0, 0, 0, {getR(ins.a)});
          break;
        case ROP_FCMP:
          rawValMap[ri] = emitToBb(curBb, SOP_FCMP, ins.aux, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_BIT_BIN:
          rawValMap[ri] = emitToBb(curBb, SOP_BIT_BIN, ins.aux, 0, 0, {getR(ins.a), getR(ins.b)});
          break;
        case ROP_BIT_NOT:
          rawValMap[ri] = emitToBb(curBb, SOP_BIT_NOT, 0, 0, 0, {getR(ins.a)});
          break;
        case ROP_LNOT:
          rawValMap[ri] = emitToBb(curBb, SOP_LNOT, 0, 0, 0, {getR(ins.a)});
          break;
        case ROP_MATH1: {
          u32 a0 = getR(ins.a);
          switch (ins.aux) {
          case 0: case 1: case 2: case 3: case 4: case 5: case 8: case 18: case 19:
            rawValMap[ri] = emitToBb(curBb, SOP_MATH1_HW, ins.aux, 0, 0, {a0});
            break;
          default: {
            u32 hid = H_SIGN;
            switch (ins.aux) {
            case 6: hid = H_SIGN; break;
            case 7: hid = H_CLZ32; break;
            case 9: hid = H_EXP; break;
            case 10: hid = H_EXP2; break;
            case 11: hid = H_LOG; break;
            case 12: hid = H_LOG2; break;
            case 13: hid = H_LOG10; break;
            case 14: hid = H_SIN; break;
            case 15: hid = H_COS; break;
            case 16: hid = H_TAN; break;
            case 17: hid = H_TANH; break;
            case 20: hid = H_IS_INT; break;
            case 21: hid = H_IS_SAFE_INT; break;
            default: err = "Unknown MATH1 id"; return false;
            }
            sf.hasCall = true;
            rawValMap[ri] = emitToBb(curBb, SOP_CALL, 0, nUserFns + hid, 0, {a0});
            break;
          }
          }
          break;
        }
        case ROP_MATH2: {
          u32 a0 = getR(ins.a), a1 = getR(ins.b);
          if (ins.aux == 0 || ins.aux == 1) {
            rawValMap[ri] = emitToBb(curBb, SOP_FMINMAX_HW, ins.aux, 0, 0, {a0, a1});
            break;
          }
          if (ins.aux == 4) {
            rawValMap[ri] = emitToBb(curBb, SOP_HYPOT_HW, 0, 0, 0, {a0, a1});
            break;
          }
          u32 hid = (ins.aux == 2) ? H_POW : H_ATAN2;
          if (ins.aux != 2 && ins.aux != 3) { err = "Unknown MATH2 id"; return false; }
          sf.hasCall = true;
          rawValMap[ri] = emitToBb(curBb, SOP_CALL, 0, nUserFns + hid, 0, {a0, a1});
          break;
        }
        case ROP_ARR_LOAD:
        case ROP_ARR_LOAD_INBOUNDS: {
          if (ins.aux < 1 || ins.aux > 4) { err = "Invalid ARR_LOAD elemKind"; return false; }
          u64 eb = (ins.aux == 1) ? 8 : (ins.aux == 3 ? 1 : 4);
          if (static_cast<u64>(ins.a) + static_cast<u64>(ins.b) * eb > static_cast<u64>(maxMemBytes)) {
            err = "ARR_LOAD static range exceeds maxMem";
            return false;
          }
          SsaOp lop = (ins.op == ROP_ARR_LOAD_INBOUNDS) ? SOP_ARR_LOAD_INBOUNDS : SOP_ARR_LOAD;
          rawValMap[ri] = emitToBb(curBb, lop, ins.aux, ins.a, ins.b, {ctxVal, getR(ins.c)});
          break;
        }
        case ROP_ARR_STORE:
        case ROP_ARR_STORE_INBOUNDS: {
          if (ins.aux < 1 || ins.aux > 4 || ins.c + 2 > rf.extra.size()) {
            err = "Invalid ARR_STORE";
            return false;
          }
          u64 eb = (ins.aux == 1) ? 8 : (ins.aux == 3 ? 1 : 4);
          if (static_cast<u64>(ins.a) + static_cast<u64>(ins.b) * eb > static_cast<u64>(maxMemBytes)) {
            err = "ARR_STORE static range exceeds maxMem";
            return false;
          }
          SsaOp sop = (ins.op == ROP_ARR_STORE_INBOUNDS) ? SOP_ARR_STORE_INBOUNDS : SOP_ARR_STORE;
          emitToBb(curBb, sop, ins.aux, ins.a, ins.b,
                   {ctxVal, getR(rf.extra[ins.c]), getR(rf.extra[ins.c + 1])});
          break;
        }
        case ROP_ARR_ZERO: {
          if (static_cast<u64>(ins.a) + static_cast<u64>(ins.b) > static_cast<u64>(maxMemBytes)) {
            err = "ARR_ZERO static range exceeds maxMem";
            return false;
          }
          sf.hasCall = true;
          u64 offBits = std::bit_cast<u64>(static_cast<double>(ins.a));
          u64 lenBits = std::bit_cast<u64>(static_cast<double>(ins.b));
          u32 offV = emitToBb(curBb, SOP_CONST_F64, 0, static_cast<u32>(offBits), static_cast<u32>(offBits >> 32), {});
          u32 lenV = emitToBb(curBb, SOP_CONST_F64, 0, static_cast<u32>(lenBits), static_cast<u32>(lenBits >> 32), {});
          emitToBb(curBb, SOP_CALL, 0, nUserFns + H_ARR_ZERO, 0, {ctxVal, offV, lenV});
          break;
        }
        case ROP_CALL_FN: {
          if (ins.u16a >= nUserFns || ins.a + ins.aux > rf.extra.size()) {
            err = "Invalid CALL_FN target or args";
            return false;
          }
          sf.hasCall = true;
          if (!depthActive) {
            u32 callBb = static_cast<u32>(bbs.size());
            bbs.emplace_back();
            emitToBb(curBb, SOP_DEPTH_BR, 0, BB_TRAP_STACK_POP, callBb, {ctxVal});
            curBb = callBb;
            depthActive = true;
          }
          std::vector<u32> cargs;
          cargs.reserve(1 + ins.aux);
          cargs.push_back(ctxVal);
          for (u8 ai = 0; ai < ins.aux; ++ai) cargs.push_back(getR(rf.extra[ins.a + ai]));
          u32 callRes = emitToBb(curBb, SOP_CALL, 0, ins.u16a, 0, std::move(cargs));
          rawValMap[ri] = callRes;
          // If the rest of this raw block is pure arithmetic ending immediately in ROP_RET,
          // skip SOP_CHECK_TRAP_BR (our caller or host checks ctx->trapCode right on return!).
          bool tailPureRet = false;
          for (u32 rk = ri + 1; rk < en; ++rk) {
            u8 rop = rf.insts[rk].op;
            if (rop == ROP_RET) { tailPureRet = true; break; }
            if (rop != ROP_CONST_F64 && rop != ROP_LOCAL_GET && rop != ROP_LOCAL_SET &&
                rop != ROP_FADD && rop != ROP_FSUB && rop != ROP_FMUL && rop != ROP_FDIV && rop != ROP_FNEG) {
              break;
            }
          }
          if (!tailPureRet) {
            u32 contBb = static_cast<u32>(bbs.size());
            bbs.emplace_back();
            emitToBb(curBb, SOP_CHECK_TRAP_BR, 0, BB_TRAP_POP, contBb, {ctxVal});
            curBb = contBb;
          }
          break;
        }
        case ROP_FUEL_CHECK: {
          flushDepth();
          u8 cost = static_cast<u8>(ins.a > 0 && ins.a <= 255 ? ins.a : 1);
          u32 contBb = static_cast<u32>(bbs.size());
          bbs.emplace_back();
          emitToBb(curBb, SOP_FUEL_BR, cost, BB_TRAP_FUEL, contBb, {ctxVal});
          curBb = contBb;
          break;
        }
        case ROP_FUEL_CHECK_DYN: {
          flushDepth();
          u32 contBb = static_cast<u32>(bbs.size());
          bbs.emplace_back();
          emitToBb(curBb, SOP_FUEL_DYN_BR, 0, BB_TRAP_FUEL, contBb, {ctxVal, getR(ins.a)});
          curBb = contBb;
          break;
        }
        case ROP_BR: {
          if (ins.a >= nOrigBb) { err = "BR target OOB"; return false; }
          flushDepth();
          emitToBb(curBb, SOP_BR, 0, mapOrigBb(ins.a), 0, {});
          break;
        }
        case ROP_CONDBR: {
          if (ins.b >= nOrigBb || ins.c >= nOrigBb) { err = "CONDBR target OOB"; return false; }
          // Peephole fuse `c = FCMP(cc, a, b); CONDBR(c, t, f)` -> single UCOMISD/FCMP + Jcc!
          if (!bbs[curBb].insts.empty() &&
              bbs[curBb].insts.back().op == SOP_FCMP &&
              bbs[curBb].insts.back().tmpValId == getR(ins.a)) {
            auto fcmp = bbs[curBb].insts.back();
            bbs[curBb].insts.pop_back();
            flushDepth();
            emitToBb(curBb, SOP_CONDBR_FCMP, fcmp.aux, mapOrigBb(ins.b), mapOrigBb(ins.c), std::move(fcmp.ops));
          } else {
            flushDepth();
            emitToBb(curBb, SOP_CONDBR_F64, 0, mapOrigBb(ins.b), mapOrigBb(ins.c), {getR(ins.a)});
          }
          break;
        }
        case ROP_RET: {
          flushDepth();
          emitToBb(curBb, SOP_RET, 0, 0, 0, {getR(ins.a)});
          break;
        }
        case ROP_DYN_ARR_LOAD: {
          if (ins.aux < 1 || ins.aux > 4) { err = "Invalid DYN_ARR_LOAD elemKind"; return false; }
          sf.hasCall = true;
          u64 ekBits = std::bit_cast<u64>(static_cast<double>(ins.aux));
          u32 ekV = emitToBb(curBb, SOP_CONST_F64, 0, static_cast<u32>(ekBits), static_cast<u32>(ekBits >> 32), {});
          rawValMap[ri] = emitToBb(curBb, SOP_CALL, 0, nUserFns + H_DYN_LOAD, 0, {ctxVal, ekV, getR(ins.a), getR(ins.c)});
          break;
        }
        case ROP_DYN_ARR_STORE: {
          if (ins.aux < 1 || ins.aux > 4 || ins.a + 3 > rf.extra.size()) {
            err = "Invalid DYN_ARR_STORE";
            return false;
          }
          sf.hasCall = true;
          u64 ekBits = std::bit_cast<u64>(static_cast<double>(ins.aux));
          u32 ekV = emitToBb(curBb, SOP_CONST_F64, 0, static_cast<u32>(ekBits), static_cast<u32>(ekBits >> 32), {});
          emitToBb(curBb, SOP_CALL, 0, nUserFns + H_DYN_STORE, 0,
                   {ctxVal, ekV, getR(rf.extra[ins.a]), getR(rf.extra[ins.a + 1]), getR(rf.extra[ins.a + 2])});
          break;
        }
        case ROP_SIMD_KERNEL: {
          if (ins.aux < 1 || ins.aux > 7 || ins.a + 4 > rf.extra.size()) {
            err = "Invalid SIMD_KERNEL";
            return false;
          }
          flushDepth();
          sf.hasCall = true;
          u32 hid = H_SIMD_U8_MAX + (ins.aux - 1);
          u32 resS = emitToBb(curBb, SOP_CALL, 0, nUserFns + hid, 0,
                              {ctxVal, getR(rf.extra[ins.a]), getR(rf.extra[ins.a + 1]),
                               getR(rf.extra[ins.a + 2]), getR(rf.extra[ins.a + 3])});
          rawValMap[ri] = resS;
          u32 contBb = static_cast<u32>(bbs.size());
          bbs.emplace_back();
          emitToBb(curBb, SOP_CHECK_TRAP_BR, 0, BB_TRAP, contBb, {ctxVal});
          curBb = contBb;
          break;
        }
        default:
          err = "Unknown EXO1 opcode";
          return false;
        }
      }

      // If an empty/fallthrough block had no terminator (e.g. unreachable join), terminate safely
      if (!bbs[curBb].terminated) {
        flushDepth();
        u32 zv = emitToBb(curBb, SOP_CONST_F64, 0, 0, 0, {});
        emitToBb(curBb, SOP_RET, 0, 0, 0, {zv});
      }
    }

    // ------------------------------------------------------------------
    // Step 5b: Build CFG edges, compute reachable RPO blocks, & prune dead blocks
    // ------------------------------------------------------------------
    const u32 nAllBb = static_cast<u32>(bbs.size());
    for (u32 b = 0; b < nAllBb; ++b) {
      if (bbs[b].insts.empty()) continue;
      const auto &term = bbs[b].insts.back();
      if (term.op == SOP_BR) {
        bbs[b].succs.push_back(term.imm0);
      } else if (ssaOpIsTwoWayBr(term.op)) {
        bbs[b].succs.push_back(term.imm0);
        if (term.imm1 != term.imm0) bbs[b].succs.push_back(term.imm1);
      }
    }

    // Reachable DFS -> RPO
    std::vector<u8> visited(nAllBb, 0);
    std::vector<u32> postorder;
    postorder.reserve(nAllBb);
    auto dfs = [&](auto &&self, u32 b) -> void {
      visited[b] = 1;
      for (u32 s : bbs[b].succs) {
        if (!visited[s]) self(self, s);
      }
      postorder.push_back(b);
    };
    dfs(dfs, BB_PROLOGUE);
    std::vector<u32> rpo(postorder.rbegin(), postorder.rend());

    // Build preds restricted to reachable blocks
    for (u32 b : rpo) {
      for (u32 s : bbs[b].succs) {
        bbs[s].preds.push_back(b);
      }
    }

    // ------------------------------------------------------------------
    // Step 5c: Braun SSA Construction (promotes ALL LOCAL_GET/SET -> PHIs!)
    // ------------------------------------------------------------------
    // Because we may visit loop headers before backedge predecessors, we use
    // standard Braun sealing: a block is sealed once all its predecessors have
    // been processed; until sealed, reading a variable creates an incomplete PHI
    // whose operands are filled in once the block is sealed.
    std::vector<u8> sealed(nAllBb, 0);
    std::vector<u32> predsDone(nAllBb, 0);
    std::vector<std::vector<std::pair<u32, u32>>> incompletePhis(nAllBb); // (slot, phiValId)

    auto resolve = [&](u32 v) -> u32 {
      while (v != ~0u && tvals[v].replaceWith != ~0u) v = tvals[v].replaceWith;
      return v;
    };

    std::function<u32(u32, u32)> readVar;
    std::function<u32(u32, u32, u32)> addPhiOperands;

    auto tryRemoveTrivialPhi = [&](u32 phiId) -> u32 {
      u32 same = ~0u;
      for (u32 op : tvals[phiId].ops) {
        op = resolve(op);
        if (op == same || op == phiId) continue;
        if (same != ~0u) return phiId; // non-trivial
        same = op;
      }
      if (same == ~0u) same = zeroConst;
      tvals[phiId].replaceWith = same;
      return same;
    };

    addPhiOperands = [&](u32 slot, u32 bb, u32 phiId) -> u32 {
      tvals[phiId].ops.clear();
      tvals[phiId].phiBbs.clear();
      for (u32 pred : bbs[bb].preds) {
        u32 v = readVar(slot, pred);
        tvals[phiId].ops.push_back(v);
        tvals[phiId].phiBbs.push_back(pred);
      }
      return tryRemoveTrivialPhi(phiId);
    };

    readVar = [&](u32 slot, u32 bb) -> u32 {
      auto it = curDef[slot].find(bb);
      if (it != curDef[slot].end()) return resolve(it->second);
      u32 val = zeroConst;
      if (!sealed[bb]) {
        u32 phiId = addVal(SOP_PHI, 0, false, 0, 0, {});
        bbs[bb].phiIds.push_back(phiId);
        incompletePhis[bb].push_back({slot, phiId});
        val = phiId;
      } else if (bbs[bb].preds.size() == 1) {
        val = readVar(slot, bbs[bb].preds[0]);
      } else if (bbs[bb].preds.empty()) {
        val = zeroConst;
      } else {
        u32 phiId = addVal(SOP_PHI, 0, false, 0, 0, {});
        bbs[bb].phiIds.push_back(phiId);
        curDef[slot][bb] = phiId;
        val = addPhiOperands(slot, bb, phiId);
      }
      curDef[slot][bb] = val;
      return val;
    };

    auto sealBlock = [&](u32 bb) {
      if (sealed[bb]) return;
      sealed[bb] = 1;
      for (auto [slot, phiId] : incompletePhis[bb]) {
        addPhiOperands(slot, bb, phiId);
      }
      incompletePhis[bb].clear();
    };

    // Process blocks in RPO order
    sealBlock(BB_PROLOGUE);
    for (u32 b : rpo) {
      if (bbs[b].preds.size() == predsDone[b]) sealBlock(b);
      for (auto &ins : bbs[b].insts) {
        if (ins.op == SOP_PHI && ins.aux == MARK_LOCAL_GET) {
          u32 v = readVar(ins.imm0, b);
          tvals[ins.tmpValId].replaceWith = v;
        } else if (ins.op == SOP_PHI && ins.aux == MARK_LOCAL_SET) {
          u32 v = resolve(ins.ops[0]);
          curDef[ins.imm0][b] = v;
        }
      }
      for (u32 s : bbs[b].succs) {
        predsDone[s]++;
        if (predsDone[s] == bbs[s].preds.size()) sealBlock(s);
      }
    }
    // Seal any remaining blocks (e.g. multi-entry loops)
    for (u32 b : rpo) sealBlock(b);

    // One quick pass to collapse any newly-trivial PHIs after sealing loops
    bool changed = true;
    while (changed) {
      changed = false;
      for (u32 b : rpo) {
        for (u32 pid : bbs[b].phiIds) {
          if (tvals[pid].replaceWith != ~0u) continue;
          u32 r = tryRemoveTrivialPhi(pid);
          if (r != pid) changed = true;
        }
      }
    }

    // ------------------------------------------------------------------
    // Step 5c.5: Call-Free Loop-Invariant Constant Hoisting (LICM + CSE)
    // Hoists up to 8 unique SOP_CONST_F64 values per call-free natural loop
    // into its dedicated preheader so hot loops keep constants in FP registers!
    // ------------------------------------------------------------------
    std::vector<u32> rpoIdx(nAllBb, ~0u);
    for (u32 i = 0; i < rpo.size(); ++i) rpoIdx[rpo[i]] = i;

    for (u32 h : rpo) {
      if (bbs[h].preds.size() != 2) continue;
      u32 p0 = bbs[h].preds[0], p1 = bbs[h].preds[1];
      u32 pre = ~0u, back = ~0u;
      if (rpoIdx[p0] < rpoIdx[h] && rpoIdx[p1] >= rpoIdx[h]) { pre = p0; back = p1; }
      else if (rpoIdx[p1] < rpoIdx[h] && rpoIdx[p0] >= rpoIdx[h]) { pre = p1; back = p0; }
      else continue;
      if (bbs[pre].insts.empty() || bbs[pre].insts.back().op != SOP_BR || bbs[pre].insts.back().imm0 != h) continue;

      // Collect natural loop blocks via reverse DFS from back -> h
      std::vector<u8> inLoop(nAllBb, 0);
      std::vector<u32> loopBbs;
      inLoop[h] = 1;
      loopBbs.push_back(h);
      if (!inLoop[back]) {
        std::vector<u32> work{back};
        inLoop[back] = 1;
        while (!work.empty()) {
          u32 cur = work.back();
          work.pop_back();
          loopBbs.push_back(cur);
          for (u32 pr : bbs[cur].preds) {
            if (!inLoop[pr]) {
              inLoop[pr] = 1;
              work.push_back(pr);
            }
          }
        }
      }
      // Verify single-entry (all non-header preds in loop) and call-free
      bool eligible = true;
      for (u32 lb : loopBbs) {
        if (lb != h) {
          for (u32 pr : bbs[lb].preds) {
            if (!inLoop[pr]) { eligible = false; break; }
          }
        }
        if (!eligible) break;
        for (const auto &ins : bbs[lb].insts) {
          if (ins.op == SOP_CALL) { eligible = false; break; }
        }
        if (!eligible) break;
      }
      if (!eligible) continue;

      // Hoist & deduplicate up to 6 unique f64 constants + up to 2 scratchBase+baseOff ptrs to preheader!
      std::unordered_map<u64, u32> hoisted;
      std::unordered_map<u32, u32> hoistedBase;
      for (u32 lb : loopBbs) {
        for (auto &ins : bbs[lb].insts) {
          if (ins.op == SOP_CONST_F64 && ins.tmpValId != ~0u) {
            u64 key = static_cast<u64>(ins.imm0) | (static_cast<u64>(ins.imm1) << 32);
            auto it = hoisted.find(key);
            if (it != hoisted.end()) {
              tvals[ins.tmpValId].replaceWith = it->second;
              ins.op = SOP_PHI;
              ins.aux = MARK_LOCAL_SET; // skipped in Step 5d
            } else if (hoisted.size() < 6) {
              u32 hid = addVal(SOP_CONST_F64, 1, false, ins.imm0, ins.imm1, {});
              TmpInst hInst{SOP_CONST_F64, 1, false, ins.imm0, ins.imm1, {}, hid};
              bbs[pre].insts.insert(bbs[pre].insts.end() - 1, std::move(hInst));
              hoisted[key] = hid;
              tvals[ins.tmpValId].replaceWith = hid;
              ins.op = SOP_PHI;
              ins.aux = MARK_LOCAL_SET;
            }
          } else if ((ins.op == SOP_ARR_LOAD || ins.op == SOP_ARR_LOAD_INBOUNDS ||
                      ins.op == SOP_ARR_STORE || ins.op == SOP_ARR_STORE_INBOUNDS) &&
                     (ins.aux & 0x80) == 0) {
            u32 baseOff = ins.imm0;
            auto bit = hoistedBase.find(baseOff);
            if (bit != hoistedBase.end()) {
              ins.ops[0] = bit->second;
              ins.aux |= 0x80;
            } else if (hoistedBase.size() < 2) {
              u32 bid = addVal(SOP_SCRATCH_BASE, 1, true, baseOff, 0, {ctxVal});
              TmpInst bInst{SOP_SCRATCH_BASE, 1, true, baseOff, 0, {ctxVal}, bid};
              bbs[pre].insts.insert(bbs[pre].insts.end() - 1, std::move(bInst));
              hoistedBase[baseOff] = bid;
              ins.ops[0] = bid;
              ins.aux |= 0x80;
            }
          }
        }
      }
    }

    // ------------------------------------------------------------------
    // Step 5c.6: Single-Block Loop Native i64 Induction-Variable Promotion
    // Promotes clean integer loop counters (and small exact integer exprs
    // feeding u8/i32 array stores) from f64 -> native i64 GP registers!
    // ------------------------------------------------------------------
    auto asSmallIntConst = [&](u32 vid, i64 &outV) -> bool {
      vid = resolve(vid);
      if (vid >= tvals.size() || tvals[vid].op != SOP_CONST_F64) return false;
      u64 bits = static_cast<u64>(tvals[vid].imm0) | (static_cast<u64>(tvals[vid].imm1) << 32);
      double d = std::bit_cast<double>(bits);
      if (!std::isfinite(d) || d < -65536.0 || d > 16777216.0) return false;
      i64 iv = static_cast<i64>(d);
      if (static_cast<double>(iv) != d) return false;
      outV = iv;
      return true;
    };

    for (u32 h : rpo) {
      if (bbs[h].preds.size() != 2 || bbs[h].insts.empty()) continue;
      u32 p0 = bbs[h].preds[0], p1 = bbs[h].preds[1];
      u32 pre = ~0u;
      if (p1 == h && rpoIdx[p0] < rpoIdx[h]) pre = p0;
      else if (p0 == h && rpoIdx[p1] < rpoIdx[h]) pre = p1;
      else continue;
      if (bbs[pre].insts.empty() || bbs[pre].insts.back().op != SOP_BR || bbs[pre].insts.back().imm0 != h) continue;

      bool hasCallInH = false;
      for (const auto &ins : bbs[h].insts) {
        if (ins.op == SOP_CALL) { hasCallInH = true; break; }
      }
      if (hasCallInH) continue;

      auto &term = bbs[h].insts.back();
      if (term.op != SOP_CONDBR_FCMP || (term.aux != 2 && term.aux != 3) || term.imm0 != h) continue;
      i64 boundInt = 0;
      if (!asSmallIntConst(term.ops[1], boundInt) || boundInt < 0) continue;
      i64 endExcl = (term.aux == 3) ? (boundInt + 1) : boundInt;
      u32 ivEnd = resolve(term.ops[0]);

      // Find PHI in h whose backedge incoming val is ivEnd and pre incoming is small non-neg int
      u32 ivPhi = ~0u;
      i64 startInt = 0;
      for (u32 pid : bbs[h].phiIds) {
        if (tvals[pid].replaceWith != ~0u || tvals[pid].isI64) continue;
        u32 preV = ~0u, backV = ~0u;
        for (size_t k = 0; k < tvals[pid].phiBbs.size(); ++k) {
          if (tvals[pid].phiBbs[k] == pre) preV = resolve(tvals[pid].ops[k]);
          else if (tvals[pid].phiBbs[k] == h) backV = resolve(tvals[pid].ops[k]);
        }
        if (backV == ivEnd && asSmallIntConst(preV, startInt) && startInt >= 0 && startInt <= endExcl) {
          ivPhi = pid;
          break;
        }
      }
      if (ivPhi == ~0u) continue;

      // Verify increment chain ivPhi -> ... -> ivEnd via positive integer FADD steps (handles 1x/2x/4x unrolled loops!)
      std::unordered_map<u32, size_t> valToInstIdx;
      for (size_t idx = 0; idx < bbs[h].insts.size(); ++idx) {
        if (bbs[h].insts[idx].tmpValId != ~0u) valToInstIdx[bbs[h].insts[idx].tmpValId] = idx;
      }
      std::unordered_map<u32, u8> intDepth; // valId -> depth (0 for iv chain, 1..3 for derived exprs)
      std::vector<u32> chain;
      u32 curV = ivEnd;
      bool chainOk = false;
      for (int step = 0; step < 8; ++step) {
        if (curV == ivPhi) { chainOk = true; break; }
        auto it = valToInstIdx.find(curV);
        if (it == valToInstIdx.end()) break;
        const auto &ci = bbs[h].insts[it->second];
        i64 d = 0;
        if (ci.op != SOP_FADD || ci.ops.size() != 2) break;
        u32 op0 = resolve(ci.ops[0]), op1 = resolve(ci.ops[1]);
        if (asSmallIntConst(op1, d) && d > 0 && d <= 16) {
          chain.push_back(curV);
          curV = op0;
        } else if (asSmallIntConst(op0, d) && d > 0 && d <= 16) {
          chain.push_back(curV);
          curV = op1;
        } else break;
      }
      if (!chainOk) continue;

      intDepth[ivPhi] = 0;
      for (u32 cv : chain) intDepth[cv] = 0;

      // Expand intDepth to exact small integer arithmetic trees (depth <= 3, |const| <= 65536 -> exact < 2^52!)
      bool grew = true;
      while (grew) {
        grew = false;
        for (const auto &ins : bbs[h].insts) {
          if (ins.tmpValId == ~0u || intDepth.count(ins.tmpValId)) continue;
          if (ins.op != SOP_FADD && ins.op != SOP_FSUB && ins.op != SOP_FMUL) continue;
          u32 a = resolve(ins.ops[0]), b = resolve(ins.ops[1]);
          i64 ca = 0, cb = 0;
          bool aInt = intDepth.count(a) > 0;
          bool bInt = intDepth.count(b) > 0;
          bool aC = !aInt && asSmallIntConst(a, ca) && ca >= -65536 && ca <= 65536;
          bool bC = !bInt && asSmallIntConst(b, cb) && cb >= -65536 && cb <= 65536;
          if ((aInt || aC) && (bInt || bC) && (aInt || bInt)) {
            u8 d = std::max<u8>(aInt ? intDepth[a] : 0, bInt ? intDepth[b] : 0) + 1;
            if (d <= 3) {
              intDepth[ins.tmpValId] = d;
              grew = true;
            }
          }
        }
      }

      // Prune any derived intDepth node whose uses aren't strictly integer-compatible;
      // and verify ALL uses of ivPhi + chain + surviving intDepth across the ENTIRE function!
      bool allSafe = true;
      for (u32 b : rpo) {
        for (u32 pid : bbs[b].phiIds) {
          if (tvals[pid].replaceWith != ~0u) continue;
          for (size_t k = 0; k < tvals[pid].ops.size(); ++k) {
            u32 rv = resolve(tvals[pid].ops[k]);
            if (intDepth.count(rv)) {
              if (!(b == h && pid == ivPhi && tvals[pid].phiBbs[k] == h && rv == ivEnd)) {
                allSafe = false;
                break;
              }
            }
          }
          if (!allSafe) break;
        }
        if (!allSafe) break;
        for (size_t ii = 0; ii < bbs[b].insts.size(); ++ii) {
          const auto &ins = bbs[b].insts[ii];
          if (ins.op == SOP_PHI && (ins.aux == MARK_LOCAL_GET || ins.aux == MARK_LOCAL_SET)) continue;
          for (size_t oi = 0; oi < ins.ops.size(); ++oi) {
            u32 rv = resolve(ins.ops[oi]);
            if (!intDepth.count(rv)) continue;
            if (b != h) { allSafe = false; break; }
            bool okUse = false;
            if (ii == bbs[h].insts.size() - 1 && oi == 0 && rv == ivEnd) {
              okUse = true; // loop backedge compare
            } else if ((ins.op == SOP_ARR_LOAD || ins.op == SOP_ARR_LOAD_INBOUNDS ||
                        ins.op == SOP_ARR_STORE || ins.op == SOP_ARR_STORE_INBOUNDS) && oi == 1) {
              okUse = true; // array index!
            } else if ((ins.op == SOP_ARR_STORE || ins.op == SOP_ARR_STORE_INBOUNDS) && oi == 2 &&
                       ((ins.aux & 0x7F) == 2 || (ins.aux & 0x7F) == 3)) {
              okUse = true; // i32/u8 array store value!
            } else if (ins.tmpValId != ~0u && intDepth.count(ins.tmpValId)) {
              okUse = true; // feeds another promoted integer op!
            }
            if (!okUse) { allSafe = false; break; }
          }
          if (!allSafe) break;
        }
        if (!allSafe) break;
      }
      if (!allSafe) continue;

      // Promote ivPhi + intDepth tree to native i64 GP registers!
      std::unordered_map<i64, u32> i64Consts;
      auto getI64Const = [&](i64 val, u8 fixedAux) -> u32 {
        auto it = i64Consts.find(val);
        if (it != i64Consts.end()) return it->second;
        u64 u = static_cast<u64>(val);
        u32 cid = addVal(SOP_CONST_I64, fixedAux, true, static_cast<u32>(u), static_cast<u32>(u >> 32), {});
        TmpInst cInst{SOP_CONST_I64, fixedAux, true, static_cast<u32>(u), static_cast<u32>(u >> 32), {}, cid};
        bbs[pre].insts.insert(bbs[pre].insts.end() - 1, std::move(cInst));
        i64Consts[val] = cid;
        return cid;
      };

      u32 startI64 = getI64Const(startInt, 0);
      u32 endI64 = getI64Const(endExcl, 1);
      tvals[ivPhi].isI64 = true;
      tvals[ivPhi].aux = 1;
      for (size_t k = 0; k < tvals[ivPhi].phiBbs.size(); ++k) {
        if (tvals[ivPhi].phiBbs[k] == pre) tvals[ivPhi].ops[k] = startI64;
      }

      for (auto &ins : bbs[h].insts) {
        if (ins.tmpValId == ~0u || !intDepth.count(ins.tmpValId)) continue;
        u32 op0 = resolve(ins.ops[0]), op1 = resolve(ins.ops[1]);
        i64 cVal = 0;
        if (ins.op == SOP_FADD && intDepth.count(op0) && asSmallIntConst(op1, cVal) && cVal >= 0 && cVal <= 4095) {
          ins.op = SOP_I64_ADDI;
          ins.aux = 0;
          ins.isI64 = true;
          ins.imm0 = static_cast<u32>(cVal);
          ins.ops = {op0};
        } else if (ins.op == SOP_FADD && intDepth.count(op1) && asSmallIntConst(op0, cVal) && cVal >= 0 && cVal <= 4095) {
          ins.op = SOP_I64_ADDI;
          ins.aux = 0;
          ins.isI64 = true;
          ins.imm0 = static_cast<u32>(cVal);
          ins.ops = {op1};
        } else {
          u32 lhsI = intDepth.count(op0) ? op0 : (asSmallIntConst(op0, cVal), getI64Const(cVal, 1));
          u32 rhsI = intDepth.count(op1) ? op1 : (asSmallIntConst(op1, cVal), getI64Const(cVal, 1));
          ins.op = (ins.op == SOP_FADD) ? SOP_I64_ADD : ((ins.op == SOP_FSUB) ? SOP_I64_SUB : SOP_I64_MUL);
          ins.aux = 0;
          ins.isI64 = true;
          ins.ops = {lhsI, rhsI};
        }
        tvals[ins.tmpValId].op = ins.op;
        tvals[ins.tmpValId].aux = ins.aux;
        tvals[ins.tmpValId].isI64 = true;
        tvals[ins.tmpValId].imm0 = ins.imm0;
        tvals[ins.tmpValId].ops = ins.ops;
      }

      // Rewrite loop terminator to native i64 compare-and-branch!
      term.op = SOP_CONDBR_I64_LT;
      term.aux = 0;
      term.ops = {ivEnd, endI64};
    }

    // ------------------------------------------------------------------
    // Step 5d: Pack RPO reachable blocks & live SSA values into flat ExoSSA
    // ------------------------------------------------------------------
    std::vector<u32> bbToSsa(nAllBb, ~0u);
    sf.blockBegin = static_cast<u32>(ssa.blocks.size());
    for (u32 b : rpo) {
      bbToSsa[b] = static_cast<u32>(ssa.blocks.size());
      ssa.blocks.emplace_back();
    }
    sf.blockEnd = static_cast<u32>(ssa.blocks.size());

    std::vector<u32> valToSsa(tvals.size(), ~0u);
    sf.argBegin = static_cast<u32>(ssa.values.size());
    // Emit args first (ctx + user params)
    auto emitArgVal = [&](u32 tvId) {
      valToSsa[tvId] = static_cast<u32>(ssa.values.size());
      const auto &tv = tvals[tvId];
      ssa.values.push_back(SsaVal{SOP_ARG, tv.aux, tv.isI64, 0, 0, tv.imm0, tv.imm1});
    };
    emitArgVal(ctxVal);
    for (u32 pv : paramVals) emitArgVal(pv);
    sf.argEnd = static_cast<u32>(ssa.values.size());

    // First allocate SSA value slots for all live PHIs and instructions in RPO block order
    for (u32 b : rpo) {
      auto &sb = ssa.blocks[bbToSsa[b]];
      sb.phiBegin = static_cast<u32>(ssa.values.size());
      for (u32 pid : bbs[b].phiIds) {
        if (tvals[pid].replaceWith != ~0u) continue;
        valToSsa[pid] = static_cast<u32>(ssa.values.size());
        ssa.values.push_back(SsaVal{SOP_PHI, tvals[pid].aux, tvals[pid].isI64, 0, 0, 0, 0});
      }
      sb.phiEnd = static_cast<u32>(ssa.values.size());

      sb.instBegin = static_cast<u32>(ssa.values.size());
      for (const auto &ins : bbs[b].insts) {
        if (ins.op == SOP_PHI && (ins.aux == MARK_LOCAL_GET || ins.aux == MARK_LOCAL_SET)) continue;
        u32 ssaId = static_cast<u32>(ssa.values.size());
        if (ins.tmpValId != ~0u) valToSsa[ins.tmpValId] = ssaId;
        ssa.values.push_back(SsaVal{ins.op, ins.aux, ins.isI64, 0, 0, ins.imm0, ins.imm1});
      }
      sb.instEnd = static_cast<u32>(ssa.values.size());
    }

    // Second pass: populate operands & remapped block targets + block successors
    for (u32 b : rpo) {
      auto &sb = ssa.blocks[bbToSsa[b]];

      // Fill PHI operands: [val0..valK-1, bb0..bbK-1]
      for (u32 pid : bbs[b].phiIds) {
        if (tvals[pid].replaceWith != ~0u) continue;
        u32 ssaId = valToSsa[pid];
        auto &sv = ssa.values[ssaId];
        u32 k = static_cast<u32>(tvals[pid].ops.size());
        sv.opBegin = static_cast<u32>(ssa.operands.size());
        sv.opCount = k;
        for (u32 i = 0; i < k; ++i) {
          u32 rv = resolve(tvals[pid].ops[i]);
          ssa.operands.push_back(valToSsa[rv]);
        }
        for (u32 i = 0; i < k; ++i) {
          ssa.operands.push_back(bbToSsa[tvals[pid].phiBbs[i]]);
        }
      }

      // Fill normal instruction operands & remap branch block indices
      u32 curSsaIdx = sb.instBegin;
      for (const auto &ins : bbs[b].insts) {
        if (ins.op == SOP_PHI && (ins.aux == MARK_LOCAL_GET || ins.aux == MARK_LOCAL_SET)) continue;
        auto &sv = ssa.values[curSsaIdx++];
        sv.opBegin = static_cast<u32>(ssa.operands.size());
        sv.opCount = static_cast<u32>(ins.ops.size());
        for (u32 op : ins.ops) {
          u32 rv = resolve(op);
          ssa.operands.push_back(valToSsa[rv]);
        }
        if (sv.op == SOP_BR) {
          sv.imm0 = bbToSsa[sv.imm0];
        } else if (ssaOpIsTwoWayBr(sv.op)) {
          sv.imm0 = bbToSsa[sv.imm0];
          sv.imm1 = bbToSsa[sv.imm1];
        }
      }

      // Fill successors
      sb.succBegin = static_cast<u32>(ssa.operands.size());
      for (u32 s : bbs[b].succs) ssa.operands.push_back(bbToSsa[s]);
      sb.succEnd = static_cast<u32>(ssa.operands.size());
    }
  }
  return true;
}

// ============================================================================
// 6. TPDE Core IRAdaptor for ExoSSA (ZERO LLVM!)
// ============================================================================
class ExoValRef {
  u32 val;
public:
  explicit constexpr ExoValRef(u32 v) : val(v) {}
  explicit constexpr operator u32() const { return val; }
  bool operator==(const ExoValRef &o) const { return val == o.val; }
};

class ExoInstRef {
  u32 val;
public:
  explicit constexpr ExoInstRef(u32 v) : val(v) {}
  explicit constexpr operator u32() const { return val; }
  explicit constexpr operator ExoValRef() const { return ExoValRef(val); }
  bool operator==(const ExoInstRef &o) const { return val == o.val; }
};

struct ExoIRAdaptor {
  ExoSSA *ir;
  u32 cur_func = 0;
  u32 highest_local_val_idx = 0;

  explicit ExoIRAdaptor(ExoSSA *ir) : ir(ir) {}

  using IRValueRef = ExoValRef;
  using IRInstRef = ExoInstRef;
  enum class IRBlockRef : u32 {};
  enum class IRFuncRef : u32 {};

  static constexpr IRValueRef INVALID_VALUE_REF = static_cast<IRValueRef>(~0u);
  static constexpr IRBlockRef INVALID_BLOCK_REF = static_cast<IRBlockRef>(~0u);
  static constexpr IRFuncRef INVALID_FUNC_REF = static_cast<IRFuncRef>(~0u);

  static constexpr bool TPDE_PROVIDES_HIGHEST_VAL_IDX = true;
  static constexpr bool TPDE_LIVENESS_VISIT_ARGS = true;

  u32 func_count() const { return static_cast<u32>(ir->functions.size()); }

  auto funcs() const {
    return std::views::iota(u32{0}, func_count()) |
           std::views::transform([](u32 f) { return IRFuncRef(f); });
  }
  auto funcs_to_compile() const { return funcs(); }

  std::string_view func_link_name(IRFuncRef f) const { return ir->functions[u32(f)].name; }
  bool func_extern(IRFuncRef f) const { return ir->functions[u32(f)].declaration; }
  bool func_only_local(IRFuncRef) const { return false; }
  bool func_has_weak_linkage(IRFuncRef) const { return false; }

  bool cur_needs_unwind_info() const { return false; }
  bool cur_is_vararg() const { return false; }
  u32 cur_highest_val_idx() const { return highest_local_val_idx; }

  auto cur_args() const {
    const auto &f = ir->functions[cur_func];
    return std::views::iota(f.argBegin, f.argEnd) |
           std::views::transform([](u32 v) { return IRValueRef(v); });
  }
  static bool cur_arg_is_byval(u32) { return false; }
  static u32 cur_arg_byval_align(u32) { return 0; }
  static u32 cur_arg_byval_size(u32) { return 0; }
  static bool cur_arg_is_sret(u32) { return false; }

  auto cur_static_allocas() const {
    return std::views::empty<IRValueRef>;
  }
  static bool cur_has_dynamic_alloca() { return false; }

  IRBlockRef cur_entry_block() const {
    return static_cast<IRBlockRef>(ir->functions[cur_func].blockBegin);
  }
  auto cur_blocks() const {
    const auto &f = ir->functions[cur_func];
    return std::views::iota(f.blockBegin, f.blockEnd) |
           std::views::transform([](u32 b) { return IRBlockRef(b); });
  }
  auto block_succs(IRBlockRef b) const {
    const auto &info = ir->blocks[u32(b)];
    const u32 *d = ir->operands.data();
    return std::ranges::subrange(d + info.succBegin, d + info.succEnd) |
           std::views::transform([](u32 x) { return IRBlockRef(x); });
  }
  auto block_insts(IRBlockRef b) const {
    const auto &info = ir->blocks[u32(b)];
    return std::views::iota(info.instBegin, info.instEnd) |
           std::views::transform([](u32 x) { return IRInstRef(x); });
  }
  auto block_phis(IRBlockRef b) const {
    const auto &info = ir->blocks[u32(b)];
    return std::views::iota(info.phiBegin, info.phiEnd) |
           std::views::transform([](u32 x) { return IRValueRef(x); });
  }

  u32 block_info(IRBlockRef b) const { return ir->blocks[u32(b)].blockInfo; }
  void block_set_info(IRBlockRef b, u32 v) { ir->blocks[u32(b)].blockInfo = v; }
  u32 block_info2(IRBlockRef b) const { return ir->blocks[u32(b)].blockInfo2; }
  void block_set_info2(IRBlockRef b, u32 v) { ir->blocks[u32(b)].blockInfo2 = v; }

  std::string_view block_fmt_ref(IRBlockRef) const { return "bb"; }
  std::string_view value_fmt_ref(IRValueRef) const { return "v"; }
  std::string_view inst_fmt_ref(IRInstRef) const { return "i"; }

  tpde::ValLocalIdx val_local_idx(IRValueRef v) const {
    return tpde::ValLocalIdx(u32(v) - ir->functions[cur_func].argBegin);
  }
  bool val_is_phi(IRValueRef v) const { return ir->values[u32(v)].op == SOP_PHI; }

  auto inst_operands(IRInstRef inst) const {
    const auto &info = ir->values[u32(inst)];
    const u32 *d = ir->operands.data();
    return std::ranges::subrange(d + info.opBegin, d + info.opBegin + info.opCount) |
           std::views::transform([](u32 x) { return IRValueRef(x); });
  }
  bool val_ignore_in_liveness_analysis(IRValueRef) const { return false; }

  auto inst_results(IRInstRef inst) const {
    bool is_def = ssaOpHasResult(ir->values[u32(inst)].op);
    return std::views::single(IRValueRef(inst)) | std::views::drop(!is_def);
  }
  static bool inst_fused(IRInstRef) { return false; }

  auto val_as_phi(IRValueRef v) const {
    struct PHIRef {
      const u32 *op_begin, *block_begin;
      u32 incoming_count() const { return static_cast<u32>(block_begin - op_begin); }
      IRValueRef incoming_val_for_slot(u32 s) const { return IRValueRef(op_begin[s]); }
      IRBlockRef incoming_block_for_slot(u32 s) const { return IRBlockRef(block_begin[s]); }
      IRValueRef incoming_val_for_block(IRBlockRef br) const {
        u32 blk = u32(br);
        for (const u32 *p = op_begin; p < block_begin; ++p) {
          if (block_begin[p - op_begin] == blk) return IRValueRef(*p);
        }
        return INVALID_VALUE_REF;
      }
    };
    const auto &info = ir->values[u32(v)];
    const u32 *d = ir->operands.data();
    return PHIRef{d + info.opBegin, d + info.opBegin + info.opCount};
  }

  static u32 val_alloca_size(IRValueRef) { return 0; }
  static u32 val_alloca_align(IRValueRef) { return 1; }
  void start_compile() const {}
  void end_compile() const {}

  bool switch_func(IRFuncRef f) {
    cur_func = u32(f);
    const auto &info = ir->functions[cur_func];
    if (info.declaration) { highest_local_val_idx = 0; return true; }
    u32 endVal = ir->blocks[info.blockEnd - 1].instEnd;
    highest_local_val_idx = (endVal > info.argBegin) ? (endVal - info.argBegin - 1) : 0;
    return true;
  }
  void reset() { highest_local_val_idx = 0; }
};
static_assert(tpde::IRAdaptor<ExoIRAdaptor>);

// ============================================================================
// 7. Native Codegen Backends (x86-64 AND ARM64)
// ============================================================================
#if defined(EXO_ARCH_X64)

struct ExoCompiler : tpde::x64::CompilerX64<ExoIRAdaptor, ExoCompiler> {
  using Base = tpde::x64::CompilerX64<ExoIRAdaptor, ExoCompiler>;
  using AsmReg = tpde::x64::AsmReg;
  using Config = tpde::x64::PlatformConfig;

  explicit ExoCompiler(ExoIRAdaptor *adaptor) : Base{adaptor} {}

  static constexpr u32 NUM_FIXED_ASSIGNMENTS[Config::NUM_BANKS] = {5, 10};

  bool try_force_fixed_assignment(IRValueRef v) const {
    const auto &sv = this->adaptor->ir->values[u32(v)];
    return sv.op == SOP_PHI || sv.op == SOP_SCRATCH_BASE ||
           (sv.op == SOP_CONST_F64 && sv.aux == 1) ||
           (sv.op == SOP_CONST_I64 && sv.aux == 1) ||
           (sv.op == SOP_ARG && sv.isI64);
  }

  bool cur_func_may_emit_calls() const {
    return this->adaptor->ir->functions[this->adaptor->cur_func].hasCall;
  }
  tpde::SymRef cur_personality_func() const { return {}; }

  struct ValueParts {
    tpde::RegBank bank;
    static u32 count() { return 1; }
    static u32 size_bytes(u32) { return 8; }
    tpde::RegBank reg_bank(u32) const { return bank; }
  };

  ValueParts val_parts(IRValueRef v) const {
    return ValueParts{this->adaptor->ir->values[u32(v)].isI64 ? Config::GP_BANK : Config::FP_BANK};
  }

  std::optional<ValRefSpecial> val_ref_special(IRValueRef) { return {}; }
  ValuePart val_part_ref_special(ValRefSpecial &, u32) { TPDE_UNREACHABLE("no special"); }
  void define_func_idx(IRFuncRef, u32) {}

  void matF64(u64 bits, AsmReg dst) {
    this->materialize_constant(&bits, Config::FP_BANK, 8, dst);
  }

  bool compile_inst(IRInstRef inst, InstRange) {
    const auto &ir = *this->adaptor->ir;
    const auto &v = ir.values[u32(inst)];
    auto opAt = [&](u32 i) { return IRValueRef(ir.operands[v.opBegin + i]); };

    switch (v.op) {
    case SOP_CONST_F64: {
      auto [vr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg dst = res.alloc_reg();
      u64 bits = static_cast<u64>(v.imm0) | (static_cast<u64>(v.imm1) << 32);
      matF64(bits, dst);
      res.set_modified();
      return true;
    }
    case SOP_FADD:
    case SOP_FSUB:
    case SOP_FMUL:
    case SOP_FDIV: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (dr != lr) ASM(SSE_MOVSDrr, dr, lr);
      if (v.op == SOP_FADD) ASM(SSE_ADDSDrr, dr, rr);
      else if (v.op == SOP_FSUB) ASM(SSE_SUBSDrr, dr, rr);
      else if (v.op == SOP_FMUL) ASM(SSE_MULSDrr, dr, rr);
      else ASM(SSE_DIVSDrr, dr, rr);
      res.set_modified();
      return true;
    }
    case SOP_FREM_HW: {
      // Inline hardware fmod(a, b) (zero C calls on normal finite range!)
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_reg();
      ScratchReg fQ{this};
      AsmReg q = fQ.alloc(Config::FP_BANK);
      ScratchReg g1{this}, g2{this}, gM{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      AsmReg rM = gM.alloc(Config::GP_BANK);

      auto lblSpecial = this->text_writer.label_create();
      auto lblNan = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();

      ASM(SSE_MOVSDrr, q, lr);
      ASM(SSE_DIVSDrr, q, rr);
      u64 absMsk = 0x7FFFFFFFFFFFFFFFULL;
      this->materialize_constant(&absMsk, Config::GP_BANK, 8, rM);
      // Check |b| < +Inf (excludes ±Inf and NaN)
      ASM(SSE_MOVQ_X2Grr, r1, rr);
      ASM(AND64rr, r1, rM);
      u64 infBits = 0x7FF0000000000000ULL;
      this->materialize_constant(&infBits, Config::GP_BANK, 8, r2);
      ASM(CMP64rr, r1, r2);
      this->generate_raw_jump(Jump::jae, lblSpecial);
      // Check |q| < 2^52 (excludes b==0, a==Inf/NaN, and huge |a/b|)
      ASM(SSE_MOVQ_X2Grr, r1, q);
      ASM(AND64rr, r1, rM);
      u64 big52 = 0x4330000000000000ULL;
      this->materialize_constant(&big52, Config::GP_BANK, 8, r2);
      ASM(CMP64rr, r1, r2);
      this->generate_raw_jump(Jump::jae, lblSpecial);

      // Fast path: dr = a - trunc(a / b) * b
      ASM(SSE_ROUNDSDrri, q, q, 11);
      ASM(SSE_MULSDrr, q, rr);
      ASM(SSE_MOVSDrr, dr, lr);
      ASM(SSE_SUBSDrr, dr, q);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblSpecial);
      ASM(SSE_MOVQ_X2Grr, r1, rr);
      ASM(AND64rr, r1, rM);
      this->materialize_constant(&infBits, Config::GP_BANK, 8, r2);
      ASM(CMP64rr, r1, r2);
      auto lblNotInfB = this->text_writer.label_create();
      this->generate_raw_jump(Jump::jne, lblNotInfB);
      // b == ±Inf: return a if |a| < +Inf, else NaN
      ASM(SSE_MOVQ_X2Grr, r1, lr);
      ASM(AND64rr, r1, rM);
      ASM(CMP64rr, r1, r2);
      this->generate_raw_jump(Jump::jae, lblNan);
      ASM(SSE_MOVSDrr, dr, lr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblNotInfB);
      // If b is NaN or 0, or a is Inf/NaN -> NaN
      ASM(CMP64rr, r1, r2);
      this->generate_raw_jump(Jump::ja, lblNan);
      ASM(TEST64rr, r1, r1);
      this->generate_raw_jump(Jump::je, lblNan);
      ASM(SSE_MOVQ_X2Grr, r1, lr);
      ASM(AND64rr, r1, rM);
      ASM(CMP64rr, r1, r2);
      this->generate_raw_jump(Jump::jae, lblNan);
      // Finite |a/b| >= 2^52
      ASM(SSE_ROUNDSDrri, q, q, 11);
      ASM(SSE_MULSDrr, q, rr);
      ASM(SSE_MOVSDrr, dr, lr);
      ASM(SSE_SUBSDrr, dr, q);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblNan);
      matF64(0x7FF8000000000000ULL, dr);
      this->label_place(lblDone);
      res.set_modified();
      return true;
    }
    case SOP_FNEG: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      ScratchReg gp{this};
      AsmReg gr = gp.alloc(Config::GP_BANK);
      ScratchReg msk{this};
      AsmReg mr = msk.alloc(Config::GP_BANK);
      ASM(SSE_MOVQ_X2Grr, gr, ar);
      u64 signBit = 0x8000000000000000ULL;
      this->materialize_constant(&signBit, Config::GP_BANK, 8, mr);
      ASM(XOR64rr, gr, mr);
      AsmReg dr = res.alloc_try_reuse(av);
      ASM(SSE_MOVQ_G2Xrr, dr, gr);
      res.set_modified();
      return true;
    }
    case SOP_FCMP: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ScratchReg g1{this}, g2{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      ASM(XOR32rr, r1, r1);
      ASM(XOR32rr, r2, r2);
      switch (v.aux) {
      case 0: // EQ: ordered equal (ZF=1 && PF=0)
        ASM(SSE_UCOMISDrr, lr, rr);
        ASM(SETZ8r, r1);
        ASM(SETNP8r, r2);
        ASM(AND32rr, r1, r2);
        break;
      case 1: // NE: unordered not equal (ZF=0 || PF=1)
        ASM(SSE_UCOMISDrr, lr, rr);
        ASM(SETNZ8r, r1);
        ASM(SETP8r, r2);
        ASM(OR32rr, r1, r2);
        break;
      case 2: // LT: r > l (ordered: CF=0 && ZF=0)
        ASM(SSE_UCOMISDrr, rr, lr);
        ASM(SETA8r, r1);
        break;
      case 3: // LE: r >= l (ordered: CF=0)
        ASM(SSE_UCOMISDrr, rr, lr);
        ASM(SETNC8r, r1);
        break;
      case 4: // GT: l > r (ordered: CF=0 && ZF=0)
        ASM(SSE_UCOMISDrr, lr, rr);
        ASM(SETA8r, r1);
        break;
      case 5: // GE: l >= r (ordered: CF=0)
        ASM(SSE_UCOMISDrr, lr, rr);
        ASM(SETNC8r, r1);
        break;
      }
      AsmReg dr = res.alloc_reg();
      ASM(SSE_CVTSI2SD32rr, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_LNOT: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      ScratchReg zf{this}, g1{this};
      AsmReg zr = zf.alloc(Config::FP_BANK);
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      ASM(SSE_XORPDrr, zr, zr);
      ASM(XOR32rr, r1, r1);
      // truthy iff ordered and != 0; falsy iff == 0 || NaN (ZF=1!)
      ASM(SSE_UCOMISDrr, ar, zr);
      ASM(SETZ8r, r1);
      AsmReg dr = res.alloc_reg();
      ASM(SSE_CVTSI2SD32rr, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_BIT_NOT: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      ScratchReg g1{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      ASM(SSE_CVTTSD2SI64rr, r1, ar);
      ASM(NOT32r, r1);
      AsmReg dr = res.alloc_reg();
      ASM(SSE_CVTSI2SD32rr, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_BIT_BIN: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ScratchReg g1{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      if (v.aux == 3 || v.aux == 4 || v.aux == 5) {
        // Shifts require count in RCX!
        ScratchReg gcx{this};
        AsmReg rcx = gcx.alloc_specific(AsmReg::CX);
        ASM(SSE_CVTTSD2SI64rr, r1, lr);
        ASM(SSE_CVTTSD2SI64rr, rcx, rr);
        if (v.aux == 3) ASM(SHL32rr, r1, rcx);
        else if (v.aux == 4) ASM(SAR32rr, r1, rcx);
        else ASM(SHR32rr, r1, rcx);
      } else {
        ScratchReg g2{this};
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        ASM(SSE_CVTTSD2SI64rr, r1, lr);
        ASM(SSE_CVTTSD2SI64rr, r2, rr);
        if (v.aux == 0) ASM(AND32rr, r1, r2);
        else if (v.aux == 1) ASM(OR32rr, r1, r2);
        else if (v.aux == 2) ASM(XOR32rr, r1, r2);
        else ASM(IMUL32rr, r1, r2);
      }
      AsmReg dr = res.alloc_reg();
      if (v.aux == 5) {
        // USHR -> unsigned 32-bit zero-extended in 64-bit reg -> CVTSI2SD64
        ASM(MOV32rr, r1, r1); // zero-extends 32->64
        ASM(SSE_CVTSI2SD64rr, dr, r1);
      } else {
        ASM(SSE_CVTSI2SD32rr, dr, r1);
      }
      res.set_modified();
      return true;
    }
    case SOP_MATH1_HW: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      if (v.aux == 0) { // abs
        ScratchReg g1{this}, g2{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        ASM(SSE_MOVQ_X2Grr, r1, ar);
        u64 msk = 0x7FFFFFFFFFFFFFFFULL;
        this->materialize_constant(&msk, Config::GP_BANK, 8, r2);
        ASM(AND64rr, r1, r2);
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(SSE_MOVQ_G2Xrr, dr, r1);
      } else if (v.aux == 1) { // sqrt
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(SSE_SQRTSDrr, dr, ar);
      } else if (v.aux == 2 || v.aux == 3 || v.aux == 4) { // floor/ceil/trunc (SSE4.1 ROUNDSD)
        u8 imm = (v.aux == 2) ? 9 : ((v.aux == 3) ? 10 : 11);
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(SSE_ROUNDSDrri, dr, ar, imm);
      } else if (v.aux == 5) { // Exact inline ECMA-262 Math.round (zero C calls!)
        ScratchReg fTmp{this}, fCst{this};
        AsmReg fl = fTmp.alloc(Config::FP_BANK);
        AsmReg cs = fCst.alloc(Config::FP_BANK);
        ScratchReg g1{this}, g2{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        AsmReg dr = res.alloc_reg();

        auto lblRetSelf = this->text_writer.label_create();
        auto lblNegZero = this->text_writer.label_create();
        auto lblDone = this->text_writer.label_create();

        // Check |x| < 2^52 (0x4330000000000000): excludes NaN, Inf, and already-integer doubles
        ASM(SSE_MOVQ_X2Grr, r1, ar);
        u64 absMsk = 0x7FFFFFFFFFFFFFFFULL;
        this->materialize_constant(&absMsk, Config::GP_BANK, 8, r2);
        ASM(AND64rr, r1, r2);
        u64 big52 = 0x4330000000000000ULL;
        this->materialize_constant(&big52, Config::GP_BANK, 8, r2);
        ASM(CMP64rr, r1, r2);
        this->generate_raw_jump(Jump::jae, lblRetSelf);

        // Fast path: fl = floor(x); diff = x - fl; if (diff >= 0.5) fl += 1.0
        ASM(SSE_ROUNDSDrri, fl, ar, 9); // floor
        ASM(SSE_MOVSDrr, dr, ar);
        ASM(SSE_SUBSDrr, dr, fl);
        matF64(0x3FE0000000000000ULL, cs); // 0.5
        ASM(SSE_UCOMISDrr, dr, cs);
        auto lblNoInc = this->text_writer.label_create();
        this->generate_raw_jump(Jump::jb, lblNoInc);
        // Check [-0.5, -0.0) -> -0.0 (happens iff fl == -1.0 && diff >= 0.5!)
        matF64(0xBFF0000000000000ULL, cs); // -1.0
        ASM(SSE_UCOMISDrr, fl, cs);
        this->generate_raw_jump(Jump::je, lblNegZero);
        matF64(0x3FF0000000000000ULL, cs); // 1.0
        ASM(SSE_ADDSDrr, fl, cs);
        this->label_place(lblNoInc);
        ASM(SSE_MOVSDrr, dr, fl);
        this->generate_raw_jump(Jump::jmp, lblDone);

        this->label_place(lblNegZero);
        matF64(0x8000000000000000ULL, dr); // -0.0
        this->generate_raw_jump(Jump::jmp, lblDone);

        this->label_place(lblRetSelf);
        ASM(SSE_MOVSDrr, dr, ar);
        this->label_place(lblDone);
      } else if (v.aux == 8) { // fround
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(SSE_CVTSD2SSrr, dr, ar);
        ASM(SSE_CVTSS2SDrr, dr, dr);
      } else if (v.aux == 18) { // isNaN
        ScratchReg g1{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        ASM(XOR32rr, r1, r1);
        ASM(SSE_UCOMISDrr, ar, ar);
        ASM(SETP8r, r1);
        AsmReg dr = res.alloc_reg();
        ASM(SSE_CVTSI2SD32rr, dr, r1);
      } else { // 19: isFinite (|x| < +Inf)
        ScratchReg g1{this}, g2{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        ASM(SSE_MOVQ_X2Grr, r1, ar);
        u64 msk = 0x7FFFFFFFFFFFFFFFULL;
        this->materialize_constant(&msk, Config::GP_BANK, 8, r2);
        ASM(AND64rr, r1, r2);
        u64 infBits = 0x7FF0000000000000ULL;
        this->materialize_constant(&infBits, Config::GP_BANK, 8, r2);
        ASM(CMP64rr, r1, r2);
        ASM(XOR32rr, r1, r1);
        ASM(SETC8r, r1); // unsigned < 0x7FF0... catches finite only (excludes Inf & NaN!)
        AsmReg dr = res.alloc_reg();
        ASM(SSE_CVTSI2SD32rr, dr, r1);
      }
      res.set_modified();
      return true;
    }
    case SOP_FMINMAX_HW: {
      // Inline IEEE-754-2019 exact Math.min (aux=0) / Math.max (aux=1) on x86-64
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_reg();

      auto lblSlow = this->text_writer.label_create();
      auto lblNan = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();

      ASM(SSE_UCOMISDrr, lr, rr);
      this->generate_raw_jump(Jump::je, lblSlow); // ZF=1 iff equal OR NaN!
      ASM(SSE_MOVSDrr, dr, lr);
      if (v.aux == 1) ASM(SSE_MAXSDrr, dr, rr);
      else ASM(SSE_MINSDrr, dr, rr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblSlow);
      this->generate_raw_jump(Jump::jp, lblNan);
      // Equal (handles +0.0 vs -0.0 bitwise: max -> AND bits (+0 wins), min -> OR bits (-0 wins))
      {
        ScratchReg g1{this}, g2{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        ASM(SSE_MOVQ_X2Grr, r1, lr);
        ASM(SSE_MOVQ_X2Grr, r2, rr);
        if (v.aux == 1) ASM(AND64rr, r1, r2);
        else ASM(OR64rr, r1, r2);
        ASM(SSE_MOVQ_G2Xrr, dr, r1);
      }
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblNan);
      matF64(0x7FF8000000000000ULL, dr);
      this->label_place(lblDone);
      res.set_modified();
      return true;
    }
    case SOP_HYPOT_HW: {
      // Inline ECMA-262 Math.hypot(a, b): zero-divide fast path for [2^-400, 2^400) + overflow-safe fallback!
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_reg();

      ScratchReg fAx{this}, fAy{this}, fSc{this};
      AsmReg ax = fAx.alloc(Config::FP_BANK);
      AsmReg ay = fAy.alloc(Config::FP_BANK);
      AsmReg sc = fSc.alloc(Config::FP_BANK);
      ScratchReg g1{this}, g2{this}, gM{this}, gC{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      AsmReg rM = gM.alloc(Config::GP_BANK);
      AsmReg rC = gC.alloc(Config::GP_BANK);

      auto lblSlow = this->text_writer.label_create();
      auto lblInf = this->text_writer.label_create();
      auto lblZero = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();

      u64 absMsk = 0x7FFFFFFFFFFFFFFFULL;
      u64 infBits = 0x7FF0000000000000ULL;
      this->materialize_constant(&absMsk, Config::GP_BANK, 8, rM);
      ASM(SSE_MOVQ_X2Grr, r1, lr);
      ASM(AND64rr, r1, rM);
      ASM(SSE_MOVQ_G2Xrr, ax, r1);
      ASM(SSE_MOVQ_X2Grr, r2, rr);
      ASM(AND64rr, r2, rM);
      ASM(SSE_MOVQ_G2Xrr, ay, r2);

      // Single unsigned range check on max(|a|, |b|) in [2^-400, 2^400):
      // rules out NaN, Inf, 0, subnormals, and overflow/underflow in one branch!
      ASM(MOV64rr, rM, r1);
      ASM(CMP64rr, r2, r1);
      ASM(CMOVA64rr, rM, r2);
      u64 loBits = 0x26F0000000000000ULL;   // 2^-400
      u64 spanBits = 0x3200000000000000ULL; // 2^400 - 2^-400
      this->materialize_constant(&loBits, Config::GP_BANK, 8, rC);
      ASM(SUB64rr, rM, rC);
      this->materialize_constant(&spanBits, Config::GP_BANK, 8, rC);
      ASM(CMP64rr, rM, rC);
      this->generate_raw_jump(Jump::jae, lblSlow);

      // Zero-divide fast path: dr = sqrt(ax*ax + ay*ay)
      ASM(SSE_MULSDrr, ax, ax);
      ASM(SSE_MULSDrr, ay, ay);
      ASM(SSE_ADDSDrr, ax, ay);
      ASM(SSE_SQRTSDrr, dr, ax);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblSlow);
      // If either |a| == +Inf or |b| == +Inf -> +Inf (even if the other is NaN!)
      this->materialize_constant(&infBits, Config::GP_BANK, 8, rM);
      ASM(CMP64rr, r1, rM);
      this->generate_raw_jump(Jump::je, lblInf);
      ASM(CMP64rr, r2, rM);
      this->generate_raw_jump(Jump::je, lblInf);

      // sc = max(ax, ay); if (sc == 0.0) return 0.0
      ASM(SSE_MOVSDrr, sc, ax);
      ASM(SSE_MAXSDrr, sc, ay);
      ASM(SSE_XORPDrr, dr, dr);
      ASM(SSE_UCOMISDrr, sc, dr);
      this->generate_raw_jump(Jump::je, lblZero);

      // Overflow-safe scaled path: r0 = ax/sc, r1 = ay/sc, dr = sc * sqrt(r0*r0 + r1*r1)
      ASM(SSE_DIVSDrr, ax, sc);
      ASM(SSE_DIVSDrr, ay, sc);
      ASM(SSE_MULSDrr, ax, ax);
      ASM(SSE_MULSDrr, ay, ay);
      ASM(SSE_ADDSDrr, ax, ay);
      ASM(SSE_SQRTSDrr, dr, ax);
      ASM(SSE_MULSDrr, dr, sc);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblZero);
      this->generate_raw_jump(Jump::jnp, lblDone);
      matF64(0x7FF8000000000000ULL, dr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblInf);
      matF64(infBits, dr);
      this->label_place(lblDone);
      res.set_modified();
      return true;
    }
    case SOP_ARR_LOAD:
    case SOP_ARR_LOAD_INBOUNDS: {
      // Bounds-checked (or proven-inbounds BCE) load from ctx->scratchBase + baseOff + idx * elemSize
      const u8 ek = v.aux & 0x7F;
      const bool hasBase = (v.aux & 0x80) != 0;
      const bool idxIsI64 = ir.values[u32(opAt(1))].isI64;
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [ivr, iv] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg baseOrCtx = cv.load_to_reg();
      AsmReg idxIn = iv.load_to_reg();
      ScratchReg gIdx{this}, gPtr{this}, gTmp{this};
      AsmReg idxR = idxIsI64 ? idxIn : gIdx.alloc(Config::GP_BANK);
      AsmReg tmpR = gTmp.alloc(Config::GP_BANK);
      AsmReg dr = res.alloc_reg();

      if (!idxIsI64) ASM(SSE_CVTTSD2SI64rr, idxR, idxIn);
      const bool checked = (v.op == SOP_ARR_LOAD);
      auto lblOob = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();
      if (checked) {
        u64 len64 = v.imm1;
        this->materialize_constant(&len64, Config::GP_BANK, 8, tmpR);
        ASM(CMP64rr, idxR, tmpR);
        this->generate_raw_jump(Jump::jae, lblOob);
      }

      AsmReg ptrR = baseOrCtx;
      if (!hasBase) {
        ptrR = gPtr.alloc(Config::GP_BANK);
        ASM(MOV64rm, ptrR, FE_MEM(baseOrCtx, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, scratchBase))));
        if (v.imm0 != 0) {
          u64 off64 = v.imm0;
          this->materialize_constant(&off64, Config::GP_BANK, 8, tmpR);
          ASM(ADD64rr, ptrR, tmpR);
        }
      }
      if (ek == 1) { // f64
        ASM(SSE_MOVSDrm, dr, FE_MEM(ptrR, 8, idxR, 0));
      } else if (ek == 2) { // i32
        ASM(MOV32rm, tmpR, FE_MEM(ptrR, 4, idxR, 0));
        ASM(SSE_CVTSI2SD32rr, dr, tmpR);
      } else if (ek == 3) { // u8
        ASM(MOVZXr32m8, tmpR, FE_MEM(ptrR, 1, idxR, 0));
        ASM(SSE_CVTSI2SD32rr, dr, tmpR);
      } else { // f32
        ASM(SSE_MOVSSrm, dr, FE_MEM(ptrR, 4, idxR, 0));
        ASM(SSE_CVTSS2SDrr, dr, dr);
      }
      if (checked) {
        this->generate_raw_jump(Jump::jmp, lblDone);
        this->label_place(lblOob);
        matF64(0x7FF8000000000000ULL, dr); // NaN
        this->label_place(lblDone);
      }
      res.set_modified();
      return true;
    }
    case SOP_ARR_STORE:
    case SOP_ARR_STORE_INBOUNDS: {
      // Bounds-checked (or proven-inbounds BCE) store to ctx->scratchBase + baseOff + idx * elemSize
      const u8 ek = v.aux & 0x7F;
      const bool hasBase = (v.aux & 0x80) != 0;
      const bool idxIsI64 = ir.values[u32(opAt(1))].isI64;
      const bool valIsI64 = ir.values[u32(opAt(2))].isI64;
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [ivr, iv] = this->val_ref_single(opAt(1));
      auto [vvr, vv] = this->val_ref_single(opAt(2));
      AsmReg baseOrCtx = cv.load_to_reg();
      AsmReg idxIn = iv.load_to_reg();
      AsmReg valIn = vv.load_to_reg();
      ScratchReg gIdx{this}, gPtr{this}, gTmp{this};
      AsmReg idxR = idxIsI64 ? idxIn : gIdx.alloc(Config::GP_BANK);
      AsmReg tmpR = gTmp.alloc(Config::GP_BANK);

      if (!idxIsI64) ASM(SSE_CVTTSD2SI64rr, idxR, idxIn);
      const bool checked = (v.op == SOP_ARR_STORE);
      auto lblDone = this->text_writer.label_create();
      if (checked) {
        u64 len64 = v.imm1;
        this->materialize_constant(&len64, Config::GP_BANK, 8, tmpR);
        ASM(CMP64rr, idxR, tmpR);
        this->generate_raw_jump(Jump::jae, lblDone);
      }

      AsmReg ptrR = baseOrCtx;
      if (!hasBase) {
        ptrR = gPtr.alloc(Config::GP_BANK);
        ASM(MOV64rm, ptrR, FE_MEM(baseOrCtx, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, scratchBase))));
        if (v.imm0 != 0) {
          u64 off64 = v.imm0;
          this->materialize_constant(&off64, Config::GP_BANK, 8, tmpR);
          ASM(ADD64rr, ptrR, tmpR);
        }
      }
      if (ek == 1) { // f64
        ASM(SSE_MOVSDmr, FE_MEM(ptrR, 8, idxR, 0), valIn);
      } else if (ek == 2) { // i32
        if (valIsI64) {
          ASM(MOV32mr, FE_MEM(ptrR, 4, idxR, 0), valIn);
        } else {
          ASM(SSE_CVTTSD2SI64rr, tmpR, valIn);
          ASM(MOV32mr, FE_MEM(ptrR, 4, idxR, 0), tmpR);
        }
      } else if (ek == 3) { // u8
        if (valIsI64) {
          ASM(MOV8mr, FE_MEM(ptrR, 1, idxR, 0), valIn);
        } else {
          ASM(SSE_CVTTSD2SI64rr, tmpR, valIn);
          ASM(MOV8mr, FE_MEM(ptrR, 1, idxR, 0), tmpR);
        }
      } else { // f32
        ScratchReg fTmp{this};
        AsmReg fr = fTmp.alloc(Config::FP_BANK);
        ASM(SSE_CVTSD2SSrr, fr, valIn);
        ASM(SSE_MOVSSmr, FE_MEM(ptrR, 4, idxR, 0), fr);
      }
      if (checked) this->label_place(lblDone);
      return true;
    }
    case SOP_SCRATCH_BASE: {
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ctxR = cv.load_to_reg();
      AsmReg dr = res.alloc_reg();
      ASM(MOV64rm, dr, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, scratchBase))));
      if (v.imm0 != 0) {
        ScratchReg gTmp{this};
        AsmReg tmpR = gTmp.alloc(Config::GP_BANK);
        u64 off64 = v.imm0;
        this->materialize_constant(&off64, Config::GP_BANK, 8, tmpR);
        ASM(ADD64rr, dr, tmpR);
      }
      res.set_modified();
      return true;
    }
    case SOP_CONST_I64: {
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg dr = res.alloc_reg();
      u64 val = static_cast<u64>(v.imm0) | (static_cast<u64>(v.imm1) << 32);
      this->materialize_constant(&val, Config::GP_BANK, 8, dr);
      res.set_modified();
      return true;
    }
    case SOP_I64_ADDI: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (dr != lr) ASM(MOV64rr, dr, lr);
      ASM(ADD64ri, dr, static_cast<i32>(v.imm0));
      res.set_modified();
      return true;
    }
    case SOP_I64_ADD:
    case SOP_I64_SUB:
    case SOP_I64_MUL: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (dr != lr) ASM(MOV64rr, dr, lr);
      if (v.op == SOP_I64_ADD) ASM(ADD64rr, dr, rr);
      else if (v.op == SOP_I64_SUB) ASM(SUB64rr, dr, rr);
      else ASM(IMUL64rr, dr, rr);
      res.set_modified();
      return true;
    }
    case SOP_CONDBR_I64_LT: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ASM(CMP64rr, lr, rr);
      this->generate_cond_branch(Jump::jl, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_SET_TRAP: {
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ASM(MOV32mi, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, trapCode))), static_cast<i32>(v.imm0));
      return true;
    }
    case SOP_EPILOGUE_POP: {
      // Restore remDepth (++ctx->depth)
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ASM(ADD32mi, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, depth))), 1);
      return true;
    }
    case SOP_DEPTH_BR: {
      // 2-instruction remDepth countdown guard: sub dword [ctx+8], 1; jl trapStackBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ASM(SUB32mi, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, depth))), 1);
      this->generate_cond_branch(Jump::jl, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_FUEL_BR: {
      // 2-instruction hot-path fuel check: sub qword [ctx], cost; jle trapFuelBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ASM(SUB64mi, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, fuel))), static_cast<i32>(v.aux));
      this->generate_cond_branch(Jump::jle, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_FUEL_DYN_BR: {
      // Counted-loop fuel pre-debit: sub qword [ctx], i64(trips); jle trapFuelBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [tvr, tv] = this->val_ref_single(opAt(1));
      AsmReg ctxR = cv.load_to_reg();
      AsmReg tripsF = tv.load_to_reg();
      ScratchReg g1{this};
      AsmReg tr = g1.alloc(Config::GP_BANK);
      ASM(SSE_CVTTSD2SI64rr, tr, tripsF);
      ASM(SUB64mr, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, fuel))), tr);
      this->generate_cond_branch(Jump::jle, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_CHECK_TRAP_BR: {
      // 2-instruction callee trap propagation: cmp dword [ctx+16], 0; jne trapBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ASM(CMP32mi, FE_MEM(ctxR, 0, FE_NOREG, static_cast<i32>(offsetof(ExoCtx, trapCode))), 0);
      this->generate_cond_branch(Jump::jne, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_CALL: {
      auto resRef = this->result_ref(IRValueRef(inst));
      tpde::util::SmallVector<CallArg, 10> args;
      for (u32 i = 0; i < v.opCount; ++i) args.push_back(CallArg{opAt(i)});
      this->generate_call(this->func_syms[v.imm0], args, &resRef);
      return true;
    }
    case SOP_BR: {
      this->generate_uncond_branch(IRBlockRef(v.imm0));
      return true;
    }
    case SOP_CONDBR_FCMP: {
      // Direct single-UCOMISD conditional branch (zero materialization to f64!)
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      IRBlockRef tBb = IRBlockRef(v.imm0);
      IRBlockRef fBb = IRBlockRef(v.imm1);
      switch (v.aux) {
      case 0: { // EQ (ordered: ZF=1 && PF=0) -> if PF=1 jump false, else je true
        ASM(SSE_UCOMISDrr, lr, rr);
        auto lblCheckZ = this->text_writer.label_create();
        this->generate_raw_jump(Jump::jnp, lblCheckZ);
        this->generate_uncond_branch(fBb);
        this->label_place(lblCheckZ);
        this->generate_cond_branch(Jump::je, tBb, fBb);
        break;
      }
      case 1: { // NE (unordered: ZF=0 || PF=1) -> if PF=1 jump true, else jne true
        ASM(SSE_UCOMISDrr, lr, rr);
        auto lblCheckZ = this->text_writer.label_create();
        this->generate_raw_jump(Jump::jnp, lblCheckZ);
        this->generate_uncond_branch(tBb);
        this->label_place(lblCheckZ);
        this->generate_cond_branch(Jump::jne, tBb, fBb);
        break;
      }
      case 2: // LT: r > l (ordered: ja)
        ASM(SSE_UCOMISDrr, rr, lr);
        this->generate_cond_branch(Jump::ja, tBb, fBb);
        break;
      case 3: // LE: r >= l (ordered: jae)
        ASM(SSE_UCOMISDrr, rr, lr);
        this->generate_cond_branch(Jump::jae, tBb, fBb);
        break;
      case 4: // GT: l > r (ordered: ja)
        ASM(SSE_UCOMISDrr, lr, rr);
        this->generate_cond_branch(Jump::ja, tBb, fBb);
        break;
      case 5: // GE: l >= r (ordered: jae)
        ASM(SSE_UCOMISDrr, lr, rr);
        this->generate_cond_branch(Jump::jae, tBb, fBb);
        break;
      }
      return true;
    }
    case SOP_CONDBR_F64: {
      // Truthy iff ordered and != 0.0 (ZF == 0 after UCOMISD with 0.0!)
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg cr = cv.load_to_reg();
      ScratchReg zf{this};
      AsmReg zr = zf.alloc(Config::FP_BANK);
      ASM(SSE_XORPDrr, zr, zr);
      ASM(SSE_UCOMISDrr, cr, zr);
      this->generate_cond_branch(Jump::jne, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_RET: {
      RetBuilder rb{*this->derived(), *this->cur_cc_assigner()};
      rb.add(opAt(0));
      rb.ret();
      return true;
    }
    default:
      return false;
    }
  }
};

#elif defined(EXO_ARCH_A64)

struct ExoCompiler : tpde::a64::CompilerA64<ExoIRAdaptor, ExoCompiler> {
  using Base = tpde::a64::CompilerA64<ExoIRAdaptor, ExoCompiler>;
  using AsmReg = tpde::a64::AsmReg;
  using Config = tpde::a64::PlatformConfig;

  explicit ExoCompiler(ExoIRAdaptor *adaptor) : Base{adaptor} {}

  static constexpr u32 NUM_FIXED_ASSIGNMENTS[Config::NUM_BANKS] = {8, 16};

  bool try_force_fixed_assignment(IRValueRef v) const {
    const auto &sv = this->adaptor->ir->values[u32(v)];
    return sv.op == SOP_PHI || sv.op == SOP_SCRATCH_BASE ||
           (sv.op == SOP_CONST_F64 && sv.aux == 1) ||
           (sv.op == SOP_CONST_I64 && sv.aux == 1) ||
           (sv.op == SOP_ARG && sv.isI64);
  }

  bool cur_func_may_emit_calls() const {
    return this->adaptor->ir->functions[this->adaptor->cur_func].hasCall;
  }
  tpde::SymRef cur_personality_func() const { return {}; }

  struct ValueParts {
    tpde::RegBank bank;
    static u32 count() { return 1; }
    static u32 size_bytes(u32) { return 8; }
    tpde::RegBank reg_bank(u32) const { return bank; }
  };

  ValueParts val_parts(IRValueRef v) const {
    return ValueParts{this->adaptor->ir->values[u32(v)].isI64 ? Config::GP_BANK : Config::FP_BANK};
  }

  std::optional<ValRefSpecial> val_ref_special(IRValueRef) { return {}; }
  ValuePart val_part_ref_special(ValRefSpecial &, u32) { TPDE_UNREACHABLE("no special"); }
  void define_func_idx(IRFuncRef, u32) {}

  void matF64(u64 bits, AsmReg dst) {
    this->materialize_constant(&bits, Config::FP_BANK, 8, dst);
  }

  bool compile_inst(IRInstRef inst, InstRange) {
    const auto &ir = *this->adaptor->ir;
    const auto &v = ir.values[u32(inst)];
    auto opAt = [&](u32 i) { return IRValueRef(ir.operands[v.opBegin + i]); };

    switch (v.op) {
    case SOP_CONST_F64: {
      auto [vr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg dst = res.alloc_reg();
      u64 bits = static_cast<u64>(v.imm0) | (static_cast<u64>(v.imm1) << 32);
      matF64(bits, dst);
      res.set_modified();
      return true;
    }
    case SOP_FADD:
    case SOP_FSUB:
    case SOP_FMUL:
    case SOP_FDIV: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (v.op == SOP_FADD) ASM(FADDd, dr, lr, rr);
      else if (v.op == SOP_FSUB) ASM(FSUBd, dr, lr, rr);
      else if (v.op == SOP_FMUL) ASM(FMULd, dr, lr, rr);
      else ASM(FDIVd, dr, lr, rr);
      res.set_modified();
      return true;
    }
    case SOP_FREM_HW: {
      // Inline hardware fmod(a, b) on ARM64 (FDIVd + FRINTZd + fused FMSUBd, zero C calls!)
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_reg();
      ScratchReg fQ{this};
      AsmReg q = fQ.alloc(Config::FP_BANK);
      ScratchReg g1{this}, g2{this}, gM{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      AsmReg rM = gM.alloc(Config::GP_BANK);

      auto lblSpecial = this->text_writer.label_create();
      auto lblNan = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();

      ASM(FDIVd, q, lr, rr);
      u64 absMsk = 0x7FFFFFFFFFFFFFFFULL;
      u64 infBits = 0x7FF0000000000000ULL;
      u64 big52 = 0x4330000000000000ULL;
      this->materialize_constant(&absMsk, Config::GP_BANK, 8, rM);
      ASM(FMOVxd, r1, rr);
      ASM(ANDx, r1, r1, rM);
      this->materialize_constant(&infBits, Config::GP_BANK, 8, r2);
      ASM(CMPx, r1, r2);
      this->generate_raw_jump(Jump::Jcs, lblSpecial); // |b| >= +Inf (Inf or NaN)
      ASM(FMOVxd, r1, q);
      ASM(ANDx, r1, r1, rM);
      this->materialize_constant(&big52, Config::GP_BANK, 8, r2);
      ASM(CMPx, r1, r2);
      this->generate_raw_jump(Jump::Jcs, lblSpecial); // |q| >= 2^52 (or NaN/Inf)

      // Fast path: dr = lr - trunc(lr / rr) * rr (fused single-rounding FMSUBd!)
      ASM(FRINTZd, q, q);
      ASM(FMSUBd, dr, q, rr, lr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblSpecial);
      ASM(FMOVxd, r1, rr);
      ASM(ANDx, r1, r1, rM);
      this->materialize_constant(&infBits, Config::GP_BANK, 8, r2);
      ASM(CMPx, r1, r2);
      auto lblNotInfB = this->text_writer.label_create();
      this->generate_raw_jump(Jump::Jne, lblNotInfB);
      // b == ±Inf: return a if |a| < +Inf, else NaN
      ASM(FMOVxd, r1, lr);
      ASM(ANDx, r1, r1, rM);
      ASM(CMPx, r1, r2);
      this->generate_raw_jump(Jump::Jcs, lblNan);
      ASM(FMOVd, dr, lr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblNotInfB);
      ASM(CMPx, r1, r2);
      this->generate_raw_jump(Jump::Jhi, lblNan); // b is NaN
      ASM(CMPxi, r1, 0);
      this->generate_raw_jump(Jump::Jeq, lblNan); // b == 0
      ASM(FMOVxd, r1, lr);
      ASM(ANDx, r1, r1, rM);
      ASM(CMPx, r1, r2);
      this->generate_raw_jump(Jump::Jcs, lblNan); // a is Inf/NaN
      ASM(FRINTZd, q, q);
      ASM(FMSUBd, dr, q, rr, lr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblNan);
      matF64(0x7FF8000000000000ULL, dr);
      this->label_place(lblDone);
      res.set_modified();
      return true;
    }
    case SOP_FNEG: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(av);
      ASM(FNEGd, dr, ar);
      res.set_modified();
      return true;
    }
    case SOP_FCMP: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ScratchReg g1{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      ASM(FCMP_d, lr, rr);
      // ARM64 FP condition codes:
      // EQ=DA_EQ, NE=DA_CC_NE (unordered NE), LT=DA_CC_MI, LE=DA_CC_LS, GT=DA_CC_GT, GE=DA_CC_GE
      Da64Cond cc = DA_EQ;
      switch (v.aux) {
      case 0: cc = DA_EQ; break;
      case 1: cc = DA_NE; break;
      case 2: cc = DA_MI; break;
      case 3: cc = DA_LS; break;
      case 4: cc = DA_GT; break;
      case 5: cc = DA_GE; break;
      }
      ASM(CSETw, r1, cc);
      AsmReg dr = res.alloc_reg();
      ASM(UCVTFdw, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_LNOT: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      ScratchReg g1{this}, g2{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      ASM(FCMP_0d, ar);
      // Falsy iff EQ (==0) or VS (NaN)
      ASM(CSETw, r1, DA_EQ);
      ASM(CSETw, r2, DA_VS);
      ASM(ORRw, r1, r1, r2);
      AsmReg dr = res.alloc_reg();
      ASM(UCVTFdw, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_BIT_NOT: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      ScratchReg g1{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      ASM(FCVTZSxd, r1, ar);
      ASM(MVNw, r1, r1);
      AsmReg dr = res.alloc_reg();
      ASM(SCVTFdw, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_BIT_BIN: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ScratchReg g1{this}, g2{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      ASM(FCVTZSxd, r1, lr);
      ASM(FCVTZSxd, r2, rr);
      if (v.aux == 0) ASM(ANDw, r1, r1, r2);
      else if (v.aux == 1) ASM(ORRw, r1, r1, r2);
      else if (v.aux == 2) ASM(EORw, r1, r1, r2);
      else if (v.aux == 3) ASM(LSLVw, r1, r1, r2);
      else if (v.aux == 4) ASM(ASRVw, r1, r1, r2);
      else if (v.aux == 5) ASM(LSRVw, r1, r1, r2);
      else ASM(MULw, r1, r1, r2);
      AsmReg dr = res.alloc_reg();
      if (v.aux == 5) ASM(UCVTFdw, dr, r1);
      else ASM(SCVTFdw, dr, r1);
      res.set_modified();
      return true;
    }
    case SOP_MATH1_HW: {
      auto [avr, av] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ar = av.load_to_reg();
      if (v.aux == 0) {
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(FABSd, dr, ar);
      } else if (v.aux == 1) {
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(FSQRTd, dr, ar);
      } else if (v.aux == 2) {
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(FRINTMd, dr, ar);
      } else if (v.aux == 3) {
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(FRINTPd, dr, ar);
      } else if (v.aux == 4) {
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(FRINTZd, dr, ar);
      } else if (v.aux == 5) { // Exact inline ECMA-262 Math.round on ARM64 (zero C calls!)
        ScratchReg fFl{this}, fCs{this};
        AsmReg fl = fFl.alloc(Config::FP_BANK);
        AsmReg cs = fCs.alloc(Config::FP_BANK);
        ScratchReg g1{this}, g2{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        AsmReg dr = res.alloc_reg();

        auto lblRetSelf = this->text_writer.label_create();
        auto lblNegZero = this->text_writer.label_create();
        auto lblNoInc = this->text_writer.label_create();
        auto lblDone = this->text_writer.label_create();

        ASM(FMOVxd, r1, ar);
        u64 absMsk = 0x7FFFFFFFFFFFFFFFULL;
        this->materialize_constant(&absMsk, Config::GP_BANK, 8, r2);
        ASM(ANDx, r1, r1, r2);
        u64 big52 = 0x4330000000000000ULL;
        this->materialize_constant(&big52, Config::GP_BANK, 8, r2);
        ASM(CMPx, r1, r2);
        this->generate_raw_jump(Jump::Jcs, lblRetSelf); // unsigned >= 2^52 (includes Inf & NaN)

        ASM(FRINTMd, fl, ar); // floor
        ASM(FSUBd, dr, ar, fl);
        matF64(0x3FE0000000000000ULL, cs); // 0.5
        ASM(FCMP_d, dr, cs);
        this->generate_raw_jump(Jump::Jmi, lblNoInc); // diff < 0.5
        matF64(0xBFF0000000000000ULL, cs); // -1.0
        ASM(FCMP_d, fl, cs);
        this->generate_raw_jump(Jump::Jeq, lblNegZero);
        matF64(0x3FF0000000000000ULL, cs); // 1.0
        ASM(FADDd, fl, fl, cs);
        this->label_place(lblNoInc);
        ASM(FMOVd, dr, fl);
        this->generate_raw_jump(Jump::jmp, lblDone);

        this->label_place(lblNegZero);
        matF64(0x8000000000000000ULL, dr);
        this->generate_raw_jump(Jump::jmp, lblDone);

        this->label_place(lblRetSelf);
        ASM(FMOVd, dr, ar);
        this->label_place(lblDone);
      } else if (v.aux == 8) {
        AsmReg dr = res.alloc_try_reuse(av);
        ASM(FCVTsd, dr, ar);
        ASM(FCVTds, dr, dr);
      } else if (v.aux == 18) { // isNaN
        ScratchReg g1{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        ASM(FCMP_d, ar, ar);
        ASM(CSETw, r1, DA_VS);
        AsmReg dr = res.alloc_reg();
        ASM(UCVTFdw, dr, r1);
      } else { // 19: isFinite
        ScratchReg g1{this}, g2{this};
        AsmReg r1 = g1.alloc(Config::GP_BANK);
        AsmReg r2 = g2.alloc(Config::GP_BANK);
        ASM(FMOVxd, r1, ar);
        u64 msk = 0x7FFFFFFFFFFFFFFFULL;
        this->materialize_constant(&msk, Config::GP_BANK, 8, r2);
        ASM(ANDx, r1, r1, r2);
        u64 infBits = 0x7FF0000000000000ULL;
        this->materialize_constant(&infBits, Config::GP_BANK, 8, r2);
        ASM(CMPx, r1, r2);
        ASM(CSETw, r1, DA_LO);
        AsmReg dr = res.alloc_reg();
        ASM(UCVTFdw, dr, r1);
      }
      res.set_modified();
      return true;
    }
    case SOP_FMINMAX_HW: {
      // ARMv8 FMAX/FMIN is SINGLE-INSTRUCTION IEEE-754-2019 exact (NaN-propagating & +0 > -0)!
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (v.aux == 1) ASM(FMAXd, dr, lr, rr);
      else ASM(FMINd, dr, lr, rr);
      res.set_modified();
      return true;
    }
    case SOP_HYPOT_HW: {
      // Inline ECMA-262 Math.hypot(a, b) on ARM64: zero-divide FMULd+FMADDd+FSQRTd fast path + overflow-safe fallback!
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_reg();

      ScratchReg fAx{this}, fAy{this}, fSc{this};
      AsmReg ax = fAx.alloc(Config::FP_BANK);
      AsmReg ay = fAy.alloc(Config::FP_BANK);
      AsmReg sc = fSc.alloc(Config::FP_BANK);
      ScratchReg g1{this}, g2{this}, gM{this}, gC{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      AsmReg rM = gM.alloc(Config::GP_BANK);
      AsmReg rC = gC.alloc(Config::GP_BANK);

      auto lblSlow = this->text_writer.label_create();
      auto lblInf = this->text_writer.label_create();
      auto lblZero = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();

      ASM(FABSd, ax, lr);
      ASM(FABSd, ay, rr);
      ASM(FMOVxd, r1, ax);
      ASM(FMOVxd, r2, ay);

      // Single unsigned range check on max(|a|, |b|) in [2^-400, 2^400):
      ASM(CMPx, r1, r2);
      ASM(CSELx, rM, r1, r2, DA_HI);
      u64 loBits = 0x26F0000000000000ULL;
      u64 spanBits = 0x3200000000000000ULL;
      this->materialize_constant(&loBits, Config::GP_BANK, 8, rC);
      ASM(SUBx, rM, rM, rC);
      this->materialize_constant(&spanBits, Config::GP_BANK, 8, rC);
      ASM(CMPx, rM, rC);
      this->generate_raw_jump(Jump::Jcs, lblSlow); // unsigned >= span

      // Zero-divide 3-instruction fast path: dr = sqrt(ax*ax + ay*ay)
      ASM(FMULd, ax, ax, ax);
      ASM(FMADDd, ax, ay, ay, ax);
      ASM(FSQRTd, dr, ax);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblSlow);
      u64 infBits = 0x7FF0000000000000ULL;
      this->materialize_constant(&infBits, Config::GP_BANK, 8, rC);
      ASM(CMPx, r1, rC);
      this->generate_raw_jump(Jump::Jeq, lblInf);
      ASM(CMPx, r2, rC);
      this->generate_raw_jump(Jump::Jeq, lblInf);

      ASM(FMAXd, sc, ax, ay);
      ASM(FCMP_0d, sc);
      this->generate_raw_jump(Jump::Jeq, lblZero);

      ASM(FDIVd, ax, ax, sc);
      ASM(FDIVd, ay, ay, sc);
      ASM(FMULd, ax, ax, ax);
      ASM(FMADDd, ax, ay, ay, ax);
      ASM(FSQRTd, dr, ax);
      ASM(FMULd, dr, dr, sc);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblZero);
      matF64(0ULL, dr);
      this->generate_raw_jump(Jump::jmp, lblDone);

      this->label_place(lblInf);
      matF64(infBits, dr);
      this->label_place(lblDone);
      res.set_modified();
      return true;
    }
    case SOP_ARR_LOAD:
    case SOP_ARR_LOAD_INBOUNDS: {
      const u8 ek = v.aux & 0x7F;
      const bool hasBase = (v.aux & 0x80) != 0;
      const bool idxIsI64 = ir.values[u32(opAt(1))].isI64;
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [ivr, iv] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg baseOrCtx = cv.load_to_reg();
      AsmReg idxIn = iv.load_to_reg();
      ScratchReg gIdx{this}, gAddr{this}, gTmp{this};
      AsmReg idxR = idxIsI64 ? idxIn : gIdx.alloc(Config::GP_BANK);
      AsmReg addrR = gAddr.alloc(Config::GP_BANK);
      AsmReg tmpR = gTmp.alloc(Config::GP_BANK);
      AsmReg dr = res.alloc_reg();

      if (!idxIsI64) ASM(FCVTZSxd, idxR, idxIn);
      const bool checked = (v.op == SOP_ARR_LOAD);
      auto lblOob = this->text_writer.label_create();
      auto lblDone = this->text_writer.label_create();
      if (checked) {
        u64 len64 = v.imm1;
        this->materialize_constant(&len64, Config::GP_BANK, 8, tmpR);
        ASM(CMPx, idxR, tmpR);
        this->generate_raw_jump(Jump::Jcs, lblOob); // unsigned >=
      }

      AsmReg baseR = baseOrCtx;
      if (!hasBase) {
        ASM(LDRxu, addrR, baseOrCtx, static_cast<u32>(offsetof(ExoCtx, scratchBase)));
        if (v.imm0 != 0) {
          u64 off64 = v.imm0;
          this->materialize_constant(&off64, Config::GP_BANK, 8, tmpR);
          ASM(ADDx, addrR, addrR, tmpR);
        }
        baseR = addrR;
      }
      if (ek == 1) { // f64: base + idx*8
        ASM(ADDx_lsl, addrR, baseR, idxR, 3);
        ASM(LDRdu, dr, addrR, 0);
      } else if (ek == 2) { // i32: base + idx*4
        ASM(ADDx_lsl, addrR, baseR, idxR, 2);
        ASM(LDRwu, tmpR, addrR, 0);
        ASM(SCVTFdw, dr, tmpR);
      } else if (ek == 3) { // u8: base + idx
        ASM(ADDx, addrR, baseR, idxR);
        ASM(LDRBu, tmpR, addrR, 0);
        ASM(UCVTFdw, dr, tmpR);
      } else { // f32
        ASM(ADDx_lsl, addrR, baseR, idxR, 2);
        ASM(LDRsu, dr, addrR, 0);
        ASM(FCVTds, dr, dr);
      }
      if (checked) {
        this->generate_raw_jump(Jump::jmp, lblDone);
        this->label_place(lblOob);
        matF64(0x7FF8000000000000ULL, dr);
        this->label_place(lblDone);
      }
      res.set_modified();
      return true;
    }
    case SOP_ARR_STORE:
    case SOP_ARR_STORE_INBOUNDS: {
      const u8 ek = v.aux & 0x7F;
      const bool hasBase = (v.aux & 0x80) != 0;
      const bool idxIsI64 = ir.values[u32(opAt(1))].isI64;
      const bool valIsI64 = ir.values[u32(opAt(2))].isI64;
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [ivr, iv] = this->val_ref_single(opAt(1));
      auto [vvr, vv] = this->val_ref_single(opAt(2));
      AsmReg baseOrCtx = cv.load_to_reg();
      AsmReg idxIn = iv.load_to_reg();
      AsmReg valIn = vv.load_to_reg();
      ScratchReg gIdx{this}, gAddr{this}, gTmp{this};
      AsmReg idxR = idxIsI64 ? idxIn : gIdx.alloc(Config::GP_BANK);
      AsmReg addrR = gAddr.alloc(Config::GP_BANK);
      AsmReg tmpR = gTmp.alloc(Config::GP_BANK);

      if (!idxIsI64) ASM(FCVTZSxd, idxR, idxIn);
      const bool checked = (v.op == SOP_ARR_STORE);
      auto lblDone = this->text_writer.label_create();
      if (checked) {
        u64 len64 = v.imm1;
        this->materialize_constant(&len64, Config::GP_BANK, 8, tmpR);
        ASM(CMPx, idxR, tmpR);
        this->generate_raw_jump(Jump::Jcs, lblDone);
      }

      AsmReg baseR = baseOrCtx;
      if (!hasBase) {
        ASM(LDRxu, addrR, baseOrCtx, static_cast<u32>(offsetof(ExoCtx, scratchBase)));
        if (v.imm0 != 0) {
          u64 off64 = v.imm0;
          this->materialize_constant(&off64, Config::GP_BANK, 8, tmpR);
          ASM(ADDx, addrR, addrR, tmpR);
        }
        baseR = addrR;
      }
      if (ek == 1) {
        ASM(ADDx_lsl, addrR, baseR, idxR, 3);
        ASM(STRdu, valIn, addrR, 0);
      } else if (ek == 2) {
        ASM(ADDx_lsl, addrR, baseR, idxR, 2);
        if (valIsI64) {
          ASM(STRwu, valIn, addrR, 0);
        } else {
          ASM(FCVTZSxd, tmpR, valIn);
          ASM(STRwu, tmpR, addrR, 0);
        }
      } else if (ek == 3) {
        ASM(ADDx, addrR, baseR, idxR);
        if (valIsI64) {
          ASM(STRBu, valIn, addrR, 0);
        } else {
          ASM(FCVTZSxd, tmpR, valIn);
          ASM(STRBu, tmpR, addrR, 0);
        }
      } else {
        ScratchReg fTmp{this};
        AsmReg fr = fTmp.alloc(Config::FP_BANK);
        ASM(ADDx_lsl, addrR, baseR, idxR, 2);
        ASM(FCVTsd, fr, valIn);
        ASM(STRsu, fr, addrR, 0);
      }
      if (checked) this->label_place(lblDone);
      return true;
    }
    case SOP_SCRATCH_BASE: {
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg ctxR = cv.load_to_reg();
      AsmReg dr = res.alloc_reg();
      ASM(LDRxu, dr, ctxR, static_cast<u32>(offsetof(ExoCtx, scratchBase)));
      if (v.imm0 != 0) {
        ScratchReg gTmp{this};
        AsmReg tmpR = gTmp.alloc(Config::GP_BANK);
        u64 off64 = v.imm0;
        this->materialize_constant(&off64, Config::GP_BANK, 8, tmpR);
        ASM(ADDx, dr, dr, tmpR);
      }
      res.set_modified();
      return true;
    }
    case SOP_CONST_I64: {
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg dr = res.alloc_reg();
      u64 val = static_cast<u64>(v.imm0) | (static_cast<u64>(v.imm1) << 32);
      this->materialize_constant(&val, Config::GP_BANK, 8, dr);
      res.set_modified();
      return true;
    }
    case SOP_I64_ADDI: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (v.imm0 <= 4095) {
        ASM(ADDxi, dr, lr, v.imm0);
      } else {
        ScratchReg gTmp{this};
        AsmReg tmpR = gTmp.alloc(Config::GP_BANK);
        u64 imm64 = v.imm0;
        this->materialize_constant(&imm64, Config::GP_BANK, 8, tmpR);
        ASM(ADDx, dr, lr, tmpR);
      }
      res.set_modified();
      return true;
    }
    case SOP_I64_ADD:
    case SOP_I64_SUB:
    case SOP_I64_MUL: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      auto [dvr, res] = this->result_ref_single(IRValueRef(inst));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      AsmReg dr = res.alloc_try_reuse(lhs);
      if (v.op == SOP_I64_ADD) ASM(ADDx, dr, lr, rr);
      else if (v.op == SOP_I64_SUB) ASM(SUBx, dr, lr, rr);
      else ASM(MULx, dr, lr, rr);
      res.set_modified();
      return true;
    }
    case SOP_CONDBR_I64_LT: {
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ASM(CMPx, lr, rr);
      this->generate_cond_branch(Jump::Jlt, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_SET_TRAP: {
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ScratchReg g1{this};
      AsmReg t1 = g1.alloc(Config::GP_BANK);
      ASM(MOVZw, t1, static_cast<u16>(v.imm0));
      ASM(STRwu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, trapCode)));
      return true;
    }
    case SOP_EPILOGUE_POP: {
      // Restore remDepth (++ctx->depth)
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ScratchReg g1{this};
      AsmReg t1 = g1.alloc(Config::GP_BANK);
      ASM(LDRwu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, depth)));
      ASM(ADDwi, t1, t1, 1);
      ASM(STRwu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, depth)));
      return true;
    }
    case SOP_DEPTH_BR: {
      // 4-instruction ARM64 remDepth countdown: ldr; subs #1; str; b.lt trapStackBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ScratchReg g1{this};
      AsmReg t1 = g1.alloc(Config::GP_BANK);
      ASM(LDRwu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, depth)));
      ASM(SUBSwi, t1, t1, 1);
      ASM(STRwu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, depth)));
      this->generate_cond_branch(Jump::Jlt, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_FUEL_BR: {
      // 4-instruction hot-path ARM64 fuel check: ldr; subs; str; b.le trapFuelBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ScratchReg g1{this};
      AsmReg t1 = g1.alloc(Config::GP_BANK);
      ASM(LDRxu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, fuel)));
      ASM(SUBSxi, t1, t1, static_cast<u32>(v.aux));
      ASM(STRxu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, fuel)));
      this->generate_cond_branch(Jump::Jle, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_FUEL_DYN_BR: {
      // Counted-loop fuel pre-debit on ARM64: fcvtzs tr, trips; ldr f, [ctx]; subs f, f, tr; str; b.le trapFuelBb!
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      auto [tvr, tv] = this->val_ref_single(opAt(1));
      AsmReg ctxR = cv.load_to_reg();
      AsmReg tripsF = tv.load_to_reg();
      ScratchReg g1{this}, g2{this};
      AsmReg fR = g1.alloc(Config::GP_BANK);
      AsmReg tr = g2.alloc(Config::GP_BANK);
      ASM(FCVTZSxd, tr, tripsF);
      ASM(LDRxu, fR, ctxR, static_cast<u32>(offsetof(ExoCtx, fuel)));
      ASM(SUBSx, fR, fR, tr);
      ASM(STRxu, fR, ctxR, static_cast<u32>(offsetof(ExoCtx, fuel)));
      this->generate_cond_branch(Jump::Jle, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_CHECK_TRAP_BR: {
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg ctxR = cv.load_to_reg();
      ScratchReg g1{this};
      AsmReg t1 = g1.alloc(Config::GP_BANK);
      ASM(LDRwu, t1, ctxR, static_cast<u32>(offsetof(ExoCtx, trapCode)));
      ASM(CMPwi, t1, 0);
      this->generate_cond_branch(Jump::Jne, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_CALL: {
      auto resRef = this->result_ref(IRValueRef(inst));
      tpde::util::SmallVector<CallArg, 10> args;
      for (u32 i = 0; i < v.opCount; ++i) args.push_back(CallArg{opAt(i)});
      this->generate_call(this->func_syms[v.imm0], args, &resRef);
      return true;
    }
    case SOP_BR: {
      this->generate_uncond_branch(IRBlockRef(v.imm0));
      return true;
    }
    case SOP_CONDBR_FCMP: {
      // Direct single-FCMP conditional branch on ARM64!
      auto [lvr, lhs] = this->val_ref_single(opAt(0));
      auto [rvr, rhs] = this->val_ref_single(opAt(1));
      AsmReg lr = lhs.load_to_reg();
      AsmReg rr = rhs.load_to_reg();
      ASM(FCMP_d, lr, rr);
      Jump cc = Jump::Jeq;
      switch (v.aux) {
      case 0: cc = Jump::Jeq; break; // EQ
      case 1: cc = Jump::Jne; break; // NE (unordered)
      case 2: cc = Jump::Jmi; break; // LT (ordered)
      case 3: cc = Jump::Jls; break; // LE (ordered)
      case 4: cc = Jump::Jgt; break; // GT (ordered)
      case 5: cc = Jump::Jge; break; // GE (ordered)
      }
      this->generate_cond_branch(cc, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_CONDBR_F64: {
      // Truthy iff ordered and != 0.0: FCMP_0d -> check !=0 && !NaN -> use CSETw
      auto [cvr, cv] = this->val_ref_single(opAt(0));
      AsmReg cr = cv.load_to_reg();
      ScratchReg g1{this}, g2{this};
      AsmReg r1 = g1.alloc(Config::GP_BANK);
      AsmReg r2 = g2.alloc(Config::GP_BANK);
      ASM(FCMP_0d, cr);
      ASM(CSETw, r1, DA_EQ);
      ASM(CSETw, r2, DA_VS);
      ASM(ORRw, r1, r1, r2);
      ASM(CMPwi, r1, 0);
      this->generate_cond_branch(Jump::Jeq, IRBlockRef(v.imm0), IRBlockRef(v.imm1));
      return true;
    }
    case SOP_RET: {
      RetBuilder rb{*this->derived(), *this->cur_cc_assigner()};
      rb.add(opAt(0));
      rb.ret();
      return true;
    }
    default:
      return false;
    }
  }
};

#endif

// ============================================================================
// 8. Top-Level Compile + Map + Execute Entrypoint (C-linkable + CLI/stdio)
// ============================================================================
struct JitResult {
  bool ok = false;
  std::string stage;
  std::string error;
  u32 trapCode = TRAP_NONE;
  double value = 0.0;
  i64 fuelUsed = 0;
  double decodeSsaMs = 0.0;
  double tpdeCompileMs = 0.0;
  double mapMs = 0.0;
  double runUs = 0.0;
  size_t mappedBytes = 0;
  u32 scratchBytes = 0;
};

static bool decodeExo2(const u8 *data, size_t len, u32 maxMemBytes, ExoSSA &ssa, std::string &err) {
  if (len < 24 || data[0] != 'E' || data[1] != 'X' || data[2] != 'O' || data[3] != '2') {
    err = "Invalid EXO2 magic header";
    return false;
  }
  BinReader rd{data, len, 4, true};
  u16 fnCount = rd.rU16();
  i16 mainIdx = static_cast<i16>(rd.rU16());
  u32 staticMem = rd.rU32();
  u32 nBlocks = rd.rU32();
  u32 nVals = rd.rU32();
  u32 nOps = rd.rU32();
  if (!rd.ok || fnCount > 4096 || mainIdx < -1 || mainIdx >= static_cast<i32>(fnCount)) {
    err = "Invalid EXO2 header";
    return false;
  }
  if (staticMem > maxMemBytes) {
    err = "Static TypedArray allocation exceeds --max-mem cap";
    return false;
  }
  ssa.mainFnIdx = mainIdx;
  ssa.staticMemBytes = staticMem;
  ssa.functions.resize(static_cast<size_t>(fnCount) + H_COUNT);
  for (u32 fi = 0; fi < fnCount; ++fi) {
    auto &sf = ssa.functions[fi];
    (void)rd.rU16(); // paramCount
    sf.hasCall = (rd.rU8() != 0);
    (void)rd.rU8();
    sf.name = (static_cast<i32>(fi) == mainIdx) ? "__exo_main" : ("fn_" + std::to_string(fi));
    sf.declaration = false;
    sf.argBegin = rd.rU32();
    sf.argEnd = rd.rU32();
    sf.blockBegin = rd.rU32();
    sf.blockEnd = rd.rU32();
  }
  for (u32 hi = 0; hi < H_COUNT; ++hi) {
    auto &hf = ssa.functions[fnCount + hi];
    hf.name = HELPER_TABLE[hi].name;
    hf.declaration = true;
    hf.hasCall = false;
  }
  ssa.blocks.resize(nBlocks);
  for (u32 b = 0; b < nBlocks; ++b) {
    auto &sb = ssa.blocks[b];
    sb.phiBegin = rd.rU32(); sb.phiEnd = rd.rU32();
    sb.instBegin = rd.rU32(); sb.instEnd = rd.rU32();
    sb.succBegin = rd.rU32(); sb.succEnd = rd.rU32();
  }
  ssa.values.resize(nVals);
  for (u32 v = 0; v < nVals; ++v) {
    auto &sv = ssa.values[v];
    sv.op = static_cast<SsaOp>(rd.rU8());
    sv.aux = rd.rU8();
    sv.isI64 = (rd.rU8() != 0);
    (void)rd.rU8();
    sv.opBegin = rd.rU32(); sv.opCount = rd.rU32();
    sv.imm0 = rd.rU32(); sv.imm1 = rd.rU32();
  }
  ssa.operands.resize(nOps);
  for (u32 i = 0; i < nOps; ++i) ssa.operands[i] = rd.rU32();
  if (!rd.ok) { err = "Truncated EXO2 stream"; return false; }
  return true;
}

static JitResult compileAndRunExo1(const u8 *bytes, size_t len, int iters, int warmup,
                                   i64 fuelBudget, u32 maxMemBytes, u32 maxDepth) {
  JitResult out;
  using Clock = std::chrono::steady_clock;
  auto msBetween = [](Clock::time_point a, Clock::time_point b) {
    return std::chrono::duration<double, std::milli>(b - a).count();
  };

  auto t0 = Clock::now();
  ExoSSA ssa;
  if (len >= 4 && bytes[0] == 'E' && bytes[1] == 'X' && bytes[2] == 'O' && bytes[3] == '2') {
    if (!decodeExo2(bytes, len, maxMemBytes, ssa, out.error)) {
      out.stage = "decode";
      return out;
    }
    if (ssa.mainFnIdx < 0) {
      out.stage = "lookup";
      out.error = "No __exo_main entrypoint in EXO2 module";
      return out;
    }
  } else {
    RawModule raw;
    if (!decodeExo1(bytes, len, raw, out.error)) {
      out.stage = "decode";
      return out;
    }
    if (raw.mainFnIdx < 0) {
      out.stage = "lookup";
      out.error = "No __exo_main entrypoint in EXO1 module";
      return out;
    }
    if (!buildExoSsa(raw, maxMemBytes, ssa, out.error)) {
      out.stage = "ssa";
      return out;
    }
  }
  auto t1 = Clock::now();
  out.decodeSsaMs = msBetween(t0, t1);

  ExoIRAdaptor adaptor{&ssa};
  ExoCompiler compiler{&adaptor};
  if (!compiler.compile()) {
    out.stage = "compile";
    out.error = "TPDE core codegen failed";
    return out;
  }
  auto t2 = Clock::now();
  out.tpdeCompileMs = msBetween(t1, t2);

  tpde::elf::ElfMapper mapper;
  if (!mapper.map(compiler.assembler, &resolveHelperSymbol)) {
    out.stage = "map";
    out.error = "ElfMapper failed (MAP_JIT / relocations)";
    return out;
  }
  auto t3 = Clock::now();
  out.mapMs = msBetween(t2, t3);
  out.mappedBytes = mapper.get_mapped_range().second;

  void *fnPtr = mapper.get_sym_addr(compiler.func_syms[static_cast<u32>(ssa.mainFnIdx)]);
  if (!fnPtr) {
    out.stage = "lookup";
    out.error = "Mapped __exo_main symbol is null";
    return out;
  }

  using MainFn = double (*)(ExoCtx *);
  MainFn entry = reinterpret_cast<MainFn>(fnPtr);

  u32 allocBytes = std::max<u32>(ssa.staticMemBytes, 64u);
  std::vector<u8> arena(allocBytes, 0);
  out.scratchBytes = ssa.staticMemBytes;

  ExoCtx ctx{};
  ctx.scratchBase = arena.data();
  ctx.scratchCap = allocBytes;
  ctx.maxDepth = maxDepth;

  for (int w = 0; w < warmup; ++w) {
    ctx.fuel = fuelBudget;
    ctx.depth = maxDepth; // remDepth countdown
    ctx.trapCode = TRAP_NONE;
    entry(&ctx);
    if (ctx.trapCode != TRAP_NONE) break;
  }

  double val = 0.0;
  auto r0 = Clock::now();
  for (int i = 0; i < iters; ++i) {
    ctx.fuel = fuelBudget;
    ctx.depth = maxDepth; // remDepth countdown
    ctx.trapCode = TRAP_NONE;
    val = entry(&ctx);
    if (ctx.trapCode != TRAP_NONE) break;
  }
  auto r1 = Clock::now();

  out.trapCode = ctx.trapCode;
  out.fuelUsed = (ctx.trapCode == TRAP_OUT_OF_FUEL)
                     ? std::min<i64>(fuelBudget, fuelBudget - ctx.fuel)
                     : (fuelBudget - ctx.fuel);
  out.value = val;
  out.runUs = std::chrono::duration<double, std::micro>(r1 - r0).count() / static_cast<double>(std::max(1, iters));
  out.ok = (ctx.trapCode == TRAP_NONE);
  if (!out.ok) {
    out.stage = "trap";
    out.error = std::string("Deterministic runtime trap: ") + trapName(ctx.trapCode);
  }
  return out;
}

static std::string jsonEscape(const std::string &s) {
  std::string out = "\"";
  for (char c : s) {
    if (c == '"') out += "\\\"";
    else if (c == '\\') out += "\\\\";
    else if (c == '\n') out += "\\n";
    else out.push_back(c);
  }
  out.push_back('"');
  return out;
}

static std::string formatResultJson(const JitResult &r) {
  std::ostringstream os;
  os.precision(15);
#if defined(EXO_ARCH_X64)
  const char *arch = "x86_64";
#else
  const char *arch = "arm64";
#endif
#if defined(__APPLE__)
  const char *osName = "darwin";
#else
  const char *osName = "linux";
#endif
  if (r.ok) {
    os << "{\"status\":\"completed\",\"backend\":\"tpde-core-zero-llvm\""
       << ",\"arch\":\"" << arch << "\",\"os\":\"" << osName << "\"";
    if (std::isnan(r.value)) os << ",\"value\":\"NaN\"";
    else if (std::isinf(r.value)) os << ",\"value\":" << (r.value > 0 ? "\"Infinity\"" : "\"-Infinity\"");
    else os << ",\"value\":" << r.value;
    os << ",\"fuelUsed\":" << r.fuelUsed
       << ",\"decodeSsaMs\":" << r.decodeSsaMs
       << ",\"tpdeCompileMs\":" << r.tpdeCompileMs
       << ",\"mapMs\":" << r.mapMs
       << ",\"totalCompileMs\":" << (r.decodeSsaMs + r.tpdeCompileMs + r.mapMs)
       << ",\"runUs\":" << r.runUs
       << ",\"mappedBytes\":" << r.mappedBytes
       << ",\"scratchBytesUsed\":" << r.scratchBytes
       << "}";
  } else {
    os << "{\"status\":\"faulted\",\"backend\":\"tpde-core-zero-llvm\""
       << ",\"arch\":\"" << arch << "\",\"os\":\"" << osName << "\""
       << ",\"stage\":" << jsonEscape(r.stage)
       << ",\"kind\":" << jsonEscape(r.trapCode != TRAP_NONE ? trapName(r.trapCode) : "JitError")
       << ",\"message\":" << jsonEscape(r.error)
       << ",\"fuelUsed\":" << r.fuelUsed
       << ",\"totalCompileMs\":" << (r.decodeSsaMs + r.tpdeCompileMs + r.mapMs)
       << "}";
  }
  return os.str();
}

static std::vector<u8> hexToBytes(const std::string &hex) {
  std::vector<u8> out;
  out.reserve(hex.size() / 2);
  auto hv = [](char c) -> int {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
  };
  for (size_t i = 0; i + 1 < hex.size(); ) {
    int hi = hv(hex[i]);
    if (hi < 0) { ++i; continue; }
    int lo = hv(hex[i + 1]);
    if (lo < 0) break;
    out.push_back(static_cast<u8>((hi << 4) | lo));
    i += 2;
  }
  return out;
}

} // namespace exo

#ifndef EXO_JIT_AS_LIBRARY
int main(int argc, char **argv) {
  bool stdioMode = false;
  bool hexInput = false;
  std::string inputPath = "-";
  int iters = 1;
  int warmup = 0;
  int64_t fuel = 100000000LL;
  uint32_t maxMem = 8u * 1024u * 1024u;
  uint32_t maxDepth = 512u;

  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    if (a == "--stdio") stdioMode = true;
    else if (a == "--hex") hexInput = true;
    else if (a == "--iters" && i + 1 < argc) iters = std::max(1, std::atoi(argv[++i]));
    else if (a == "--warmup" && i + 1 < argc) warmup = std::max(0, std::atoi(argv[++i]));
    else if (a == "--fuel" && i + 1 < argc) fuel = std::max<int64_t>(1, std::atoll(argv[++i]));
    else if (a == "--max-mem" && i + 1 < argc) maxMem = static_cast<uint32_t>(std::max<long long>(4096, std::atoll(argv[++i])));
    else if (a == "--max-depth" && i + 1 < argc) maxDepth = static_cast<uint32_t>(std::max(1, std::atoi(argv[++i])));
    else if (a == "-" || a[0] != '-') inputPath = a;
  }

  if (stdioMode) {
    // Framed protocol: RUN <iters> <warmup> <fuel> <maxMem> <maxDepth> <byteLen>\n<raw-exo1-bytes>
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line == "QUIT") break;
      if (line.rfind("RUN ", 0) == 0) {
        int rIters = 1, rWarm = 0;
        long long rFuel = 100000000LL;
        unsigned long long rMem = 8ULL * 1024 * 1024;
        unsigned int rDepth = 512;
        size_t rLen = 0;
        if (std::sscanf(line.c_str(), "RUN %d %d %lld %llu %u %zu", &rIters, &rWarm, &rFuel, &rMem, &rDepth, &rLen) != 6) {
          std::cout << "{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad RUN header\"}\n" << std::flush;
          continue;
        }
        std::vector<exo::u8> payload(rLen);
        if (rLen > 0) std::cin.read(reinterpret_cast<char *>(payload.data()), static_cast<std::streamsize>(rLen));
        auto res = exo::compileAndRunExo1(payload.data(), payload.size(), std::max(1, rIters), std::max(0, rWarm),
                                          rFuel, static_cast<uint32_t>(rMem), rDepth);
        std::cout << exo::formatResultJson(res) << "\n" << std::flush;
      }
    }
    return 0;
  }

  std::vector<exo::u8> data;
  if (inputPath == "-") {
    std::ostringstream ss;
    ss << std::cin.rdbuf();
    std::string raw = ss.str();
    if (hexInput) data = exo::hexToBytes(raw);
    else data.assign(raw.begin(), raw.end());
  } else {
    std::ifstream f(inputPath, std::ios::binary);
    if (!f) {
      std::cout << "{\"status\":\"faulted\",\"stage\":\"io\",\"message\":\"Cannot open input file\"}\n";
      return 1;
    }
    std::string raw((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    if (hexInput) data = exo::hexToBytes(raw);
    else data.assign(raw.begin(), raw.end());
  }

  auto res = exo::compileAndRunExo1(data.data(), data.size(), iters, warmup, fuel, maxMem, maxDepth);
  std::cout << exo::formatResultJson(res) << "\n";
  return res.ok ? 0 : 1;
}
#endif

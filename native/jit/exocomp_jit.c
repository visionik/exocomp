// Exocomp Pure-Verin JIT Trampoline (`EXOJ` Native Executable Loader & SIMD Helper Table)
//
// Plain C11 — ZERO C++, ZERO TPDE, ZERO LLVM, ZERO dlsym, ZERO libstdc++/libc++.
// All IR lowering, SSA optimization, register allocation, and x86-64/ARM64 machine-code
// emission live in pure Verin (`src/aot/exo_ssa.verin`, `exo_regalloc.verin`,
// `exo_emit_x64.verin`, `exo_emit_a64.verin`, `exo_jit.verin`, `caps: none`).
//
// Supports Linux x86-64 (SSE2 & AVX), Linux AArch64, and macOS Apple Silicon (MAP_JIT).

#if !defined(__APPLE__)
  #define _POSIX_C_SOURCE 200809L
#endif

#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#if defined(__APPLE__)
  #include <libkern/OSCacheControl.h>
  #include <pthread.h>
#endif

#if defined(__x86_64__) || defined(_M_X64)
  #define EXO_ARCH_X64 1
  #include <emmintrin.h>
#elif defined(__aarch64__) || defined(_M_ARM64)
  #define EXO_ARCH_A64 1
  #include <arm_neon.h>
#else
  #error "Unsupported architecture (requires x86-64 or ARM64)"
#endif

// ============================================================================
// 1. Runtime Safety Context (passed as hidden arg 0 to every JIT'd function)
// ============================================================================
enum ExoTrapCode {
  TRAP_NONE = 0,
  TRAP_OUT_OF_FUEL = 1,
  TRAP_STACK_OVERFLOW = 2,
  TRAP_OUT_OF_BOUNDS = 3,
  TRAP_OUT_OF_MEMORY = 4
};

typedef struct ExoCtx {
  int64_t fuel;              // offset 0
  int32_t depth;             // offset 8 (remDepth countdown)
  uint32_t maxDepth;         // offset 12
  uint32_t trapCode;         // offset 16
  uint32_t scratchCap;       // offset 20
  uint8_t *scratchBase;      // offset 24
  void *const *helpers;      // offset 32 (allowlisted 30-entry helper table)
} ExoCtx;

_Static_assert(offsetof(ExoCtx, fuel) == 0, "ExoCtx.fuel offset");
_Static_assert(offsetof(ExoCtx, depth) == 8, "ExoCtx.depth offset");
_Static_assert(offsetof(ExoCtx, maxDepth) == 12, "ExoCtx.maxDepth offset");
_Static_assert(offsetof(ExoCtx, trapCode) == 16, "ExoCtx.trapCode offset");
_Static_assert(offsetof(ExoCtx, scratchCap) == 20, "ExoCtx.scratchCap offset");
_Static_assert(offsetof(ExoCtx, scratchBase) == 24, "ExoCtx.scratchBase offset");
_Static_assert(offsetof(ExoCtx, helpers) == 32, "ExoCtx.helpers offset");

static const char *exo_trap_name(uint32_t code) {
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
// 2. Hardcoded Allowlisted Math, Arena & SIMD Helpers (ZERO dlsym!)
// ============================================================================
static double exo_h_frem(double a, double b) { return fmod(a, b); }

static double exo_h_fmin(double a, double b) {
  if (isnan(a)) return a;
  if (isnan(b)) return b;
  if (a == 0.0 && b == 0.0) return (signbit(a) || signbit(b)) ? -0.0 : 0.0;
  return a < b ? a : b;
}

static double exo_h_fmax(double a, double b) {
  if (isnan(a)) return a;
  if (isnan(b)) return b;
  if (a == 0.0 && b == 0.0) return (!signbit(a) || !signbit(b)) ? 0.0 : -0.0;
  return a > b ? a : b;
}

static double exo_h_round(double x) {
  double ax = fabs(x);
  if (!(ax < 4503599627370496.0)) return x;
  if (x < 0.0 && x >= -0.5) return -0.0;
  double fl = floor(x);
  return (x - fl >= 0.5) ? (fl + 1.0) : fl;
}

static double exo_h_hypot(double a, double b) {
  double ax = fabs(a), ay = fabs(b);
  if (isinf(ax) || isinf(ay)) return INFINITY;
  if (isnan(ax) || isnan(ay)) return NAN;
  double sc = ax > ay ? ax : ay;
  if (sc == 0.0) return 0.0;
  double r0 = ax / sc, r1 = ay / sc;
  return sc * sqrt(r0 * r0 + r1 * r1);
}

static double exo_h_sign(double x) {
  if (x > 0.0) return 1.0;
  if (x < 0.0) return -1.0;
  return x;
}

static double exo_h_clz32(double x) {
  uint32_t v = (uint32_t)(int32_t)(int64_t)x;
  if (v == 0) return 32.0;
  return (double)__builtin_clz(v);
}

static double exo_h_exp(double x) { return exp(x); }
static double exo_h_exp2(double x) { return exp2(x); }
static double exo_h_log(double x) { return log(x); }
static double exo_h_log2(double x) { return log2(x); }
static double exo_h_log10(double x) { return log10(x); }
static double exo_h_sin(double x) { return sin(x); }
static double exo_h_cos(double x) { return cos(x); }
static double exo_h_tan(double x) { return tan(x); }
static double exo_h_tanh(double x) { return tanh(x); }
static double exo_h_pow(double a, double b) { return pow(a, b); }
static double exo_h_atan2(double a, double b) { return atan2(a, b); }

static double exo_h_is_int(double x) {
  return (isfinite(x) && trunc(x) == x) ? 1.0 : 0.0;
}

static double exo_h_is_safe_int(double x) {
  return (fabs(x) <= 9007199254740991.0 && trunc(x) == x) ? 1.0 : 0.0;
}

static double exo_h_arr_zero(ExoCtx *ctx, double offF, double lenF) {
  uint64_t off = (uint64_t)offF;
  uint64_t len = (uint64_t)lenF;
  if (off + len <= (uint64_t)ctx->scratchCap && off + len >= off) {
    memset(ctx->scratchBase + off, 0, (size_t)len);
  } else {
    ctx->trapCode = TRAP_OUT_OF_MEMORY;
  }
  return 0.0;
}

static double exo_h_dyn_load(ExoCtx *ctx, double ekF, double offF, double idxF) {
  int ek = (int)ekF;
  int64_t offI = (int64_t)offF;
  int64_t idxI = (int64_t)idxF;
  if (offI < 0 || idxI < 0) return NAN;
  uint64_t eb = (ek == 1) ? 8 : (ek == 3 ? 1 : 4);
  uint64_t pos = (uint64_t)offI + (uint64_t)idxI * eb;
  if (pos < (uint64_t)offI || pos + eb > (uint64_t)ctx->scratchCap) return NAN;
  const uint8_t *p = ctx->scratchBase + pos;
  if (ek == 1) { double d; memcpy(&d, p, 8); return d; }
  if (ek == 2) { int32_t v; memcpy(&v, p, 4); return (double)v; }
  if (ek == 3) { return (double)(*p); }
  float f; memcpy(&f, p, 4); return (double)f;
}

static double exo_h_dyn_store(ExoCtx *ctx, double ekF, double offF, double idxF, double valF) {
  int ek = (int)ekF;
  int64_t offI = (int64_t)offF;
  int64_t idxI = (int64_t)idxF;
  if (offI < 0 || idxI < 0) return 0.0;
  uint64_t eb = (ek == 1) ? 8 : (ek == 3 ? 1 : 4);
  uint64_t pos = (uint64_t)offI + (uint64_t)idxI * eb;
  if (pos < (uint64_t)offI || pos + eb > (uint64_t)ctx->scratchCap) return 0.0;
  uint8_t *p = ctx->scratchBase + pos;
  if (ek == 1) { memcpy(p, &valF, 8); }
  else if (ek == 2) { int32_t v = (int32_t)(int64_t)valF; memcpy(p, &v, 4); }
  else if (ek == 3) { *p = (uint8_t)(int64_t)valF; }
  else { float f = (float)valF; memcpy(p, &f, 4); }
  return 0.0;
}

// 128-bit Hardware SIMD Kernels (SSE2 on x86-64, NEON on Apple Silicon ARM64)
static bool simd_check_fuel_and_range(ExoCtx *ctx, int64_t n, uint64_t off, uint64_t elemBytes) {
  if (n <= 0) return false;
  ctx->fuel -= n;
  if (ctx->fuel <= 0) { ctx->trapCode = TRAP_OUT_OF_FUEL; return false; }
  uint64_t bytes = (uint64_t)n * elemBytes;
  if (off + bytes < off || off + bytes > (uint64_t)ctx->scratchCap) {
    ctx->trapCode = TRAP_OUT_OF_BOUNDS;
    return false;
  }
  return true;
}

static double exo_h_simd_u8_max(ExoCtx *ctx, double offF, double unused1, double lenF, double initAcc) {
  (void)unused1;
  int64_t n = (int64_t)lenF;
  if (n <= 0) return initAcc;
  if (offF < 0 || !simd_check_fuel_and_range(ctx, n, (uint64_t)offF, 1)) return 0.0;
  if (isnan(initAcc)) return initAcc;
  const uint8_t *p = ctx->scratchBase + (uint64_t)offF;
  uint8_t best = 0;
  int64_t i = 0;
#if defined(EXO_ARCH_X64)
  __m128i vmax = _mm_setzero_si128();
  for (; i + 16 <= n; i += 16) {
    __m128i v = _mm_loadu_si128((const __m128i *)(p + i));
    vmax = _mm_max_epu8(vmax, v);
  }
  _Alignas(16) uint8_t tmp[16];
  _mm_store_si128((__m128i *)tmp, vmax);
  for (int k = 0; k < 16; ++k) if (tmp[k] > best) best = tmp[k];
#elif defined(EXO_ARCH_A64)
  uint8x16_t vmax = vdupq_n_u8(0);
  for (; i + 16 <= n; i += 16) {
    vmax = vmaxq_u8(vmax, vld1q_u8(p + i));
  }
  best = vmaxvq_u8(vmax);
#endif
  for (; i < n; ++i) if (p[i] > best) best = p[i];
  return exo_h_fmax(initAcc, (double)best);
}

static double exo_h_simd_u8_sum(ExoCtx *ctx, double offF, double unused1, double lenF, double initAcc) {
  (void)unused1;
  int64_t n = (int64_t)lenF;
  if (n <= 0) return initAcc;
  if (offF < 0 || !simd_check_fuel_and_range(ctx, n, (uint64_t)offF, 1)) return 0.0;
  const uint8_t *p = ctx->scratchBase + (uint64_t)offF;
  uint64_t sum = 0;
  int64_t i = 0;
#if defined(EXO_ARCH_X64)
  __m128i zero = _mm_setzero_si128();
  __m128i acc = _mm_setzero_si128();
  for (; i + 16 <= n; i += 16) {
    __m128i v = _mm_loadu_si128((const __m128i *)(p + i));
    acc = _mm_add_epi64(acc, _mm_sad_epu8(v, zero));
  }
  _Alignas(16) uint64_t tmp[2];
  _mm_store_si128((__m128i *)tmp, acc);
  sum = tmp[0] + tmp[1];
#elif defined(EXO_ARCH_A64)
  for (; i + 16 <= n; i += 16) {
    sum += (uint64_t)vaddlvq_u8(vld1q_u8(p + i));
  }
#endif
  for (; i < n; ++i) sum += p[i];
  return initAcc + (double)sum;
}

static double exo_h_simd_f64_sum(ExoCtx *ctx, double offF, double unused1, double lenF, double initAcc) {
  (void)unused1;
  int64_t n = (int64_t)lenF;
  if (n <= 0) return initAcc;
  if (offF < 0 || !simd_check_fuel_and_range(ctx, n, (uint64_t)offF, 8)) return 0.0;
  const double *p = (const double *)(ctx->scratchBase + (uint64_t)offF);
  double acc = initAcc;
  int64_t i = 0;
#if defined(EXO_ARCH_X64)
  __m128d vsum0 = _mm_setzero_pd();
  __m128d vsum1 = _mm_setzero_pd();
  for (; i + 4 <= n; i += 4) {
    vsum0 = _mm_add_pd(vsum0, _mm_loadu_pd(p + i));
    vsum1 = _mm_add_pd(vsum1, _mm_loadu_pd(p + i + 2));
  }
  vsum0 = _mm_add_pd(vsum0, vsum1);
  _Alignas(16) double tmp[2];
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
  int64_t n = (int64_t)lenF;
  if (n <= 0) return initAcc;
  if (offAF < 0 || offBF < 0) { ctx->trapCode = TRAP_OUT_OF_BOUNDS; return 0.0; }
  if (!simd_check_fuel_and_range(ctx, n, (uint64_t)offAF, 8)) return 0.0;
  uint64_t offB = (uint64_t)offBF;
  uint64_t bytes = (uint64_t)n * 8;
  if (offB + bytes < offB || offB + bytes > (uint64_t)ctx->scratchCap) {
    ctx->trapCode = TRAP_OUT_OF_BOUNDS;
    return 0.0;
  }
  const double *pa = (const double *)(ctx->scratchBase + (uint64_t)offAF);
  const double *pb = (const double *)(ctx->scratchBase + offB);
  double acc = initAcc;
  int64_t i = 0;
#if defined(EXO_ARCH_X64)
  __m128d vsum0 = _mm_setzero_pd();
  __m128d vsum1 = _mm_setzero_pd();
  for (; i + 4 <= n; i += 4) {
    vsum0 = _mm_add_pd(vsum0, _mm_mul_pd(_mm_loadu_pd(pa + i), _mm_loadu_pd(pb + i)));
    vsum1 = _mm_add_pd(vsum1, _mm_mul_pd(_mm_loadu_pd(pa + i + 2), _mm_loadu_pd(pb + i + 2)));
  }
  vsum0 = _mm_add_pd(vsum0, vsum1);
  _Alignas(16) double tmp[2];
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

static double exo_h_simd_u8_xor(ExoCtx *ctx, double offF, double maskF, double lenF, double unused3) {
  (void)unused3;
  int64_t n = (int64_t)lenF;
  if (n <= 0) return 0.0;
  if (offF < 0 || !simd_check_fuel_and_range(ctx, n, (uint64_t)offF, 1)) return 0.0;
  uint8_t *p = ctx->scratchBase + (uint64_t)offF;
  uint8_t m = (uint8_t)((int64_t)maskF & 255);
  int64_t i = 0;
#if defined(EXO_ARCH_X64)
  __m128i vm = _mm_set1_epi8((char)m);
  for (; i + 16 <= n; i += 16) {
    __m128i v = _mm_loadu_si128((const __m128i *)(p + i));
    _mm_storeu_si128((__m128i *)(p + i), _mm_xor_si128(v, vm));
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

#define EXO_INV_LN2 1.44269504088896340736
#define EXO_LN2_HI  0x1.62e42fefa0000p-1
#define EXO_LN2_LO  0x1.cf79abc9e3b3ap-40

#if defined(EXO_ARCH_X64)
static inline __m128d simd_exp2(__m128d x) {
  const __m128d invLn2 = _mm_set1_pd(EXO_INV_LN2);
  const __m128d magic  = _mm_set1_pd(6755399441055744.0);
  const __m128d ln2Hi  = _mm_set1_pd(EXO_LN2_HI);
  const __m128d ln2Lo  = _mm_set1_pd(EXO_LN2_LO);

  __m128d t = _mm_add_pd(_mm_mul_pd(x, invLn2), magic);
  __m128d k = _mm_sub_pd(t, magic);
  __m128i ki = _mm_castpd_si128(t);
  __m128i bias = _mm_set_epi32(0, 1023, 0, 1023);
  __m128i scale = _mm_slli_epi64(_mm_add_epi32(ki, bias), 52);

  __m128d r = _mm_sub_pd(_mm_sub_pd(x, _mm_mul_pd(k, ln2Hi)), _mm_mul_pd(k, ln2Lo));
  __m128d r2 = _mm_mul_pd(r, r);
  __m128d r4 = _mm_mul_pd(r2, r2);
  __m128d r8 = _mm_mul_pd(r4, r4);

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

static inline __m128d simd_log2(__m128d p) {
  const __m128i vOff  = _mm_set1_epi64x(0x00095F619980C433LL);
  const __m128i vMask = _mm_set1_epi64x(0x000FFFFFFFFFFFFFLL);
  const __m128i vBase = _mm_set1_epi64x(0x3FE6A09E667F3BCDLL);
  const __m128d vOne  = _mm_set1_pd(1.0);
  const __m128d vTwo  = _mm_set1_pd(2.0);
  const __m128d ln2Hi = _mm_set1_pd(EXO_LN2_HI);
  const __m128d ln2Lo = _mm_set1_pd(EXO_LN2_LO);

  __m128i ua = _mm_add_epi64(_mm_castpd_si128(p), vOff);
  __m128i eInt = _mm_srli_epi64(ua, 52);
  __m128i eBits = _mm_or_si128(eInt, _mm_set1_epi64x(0x4330000000000000LL));
  __m128d e = _mm_sub_pd(_mm_castsi128_pd(eBits), _mm_set1_pd(4503599627371519.0));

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
static inline float64x2_t simd_exp2(float64x2_t x) {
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

static inline float64x2_t simd_log2(float64x2_t p) {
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
  int64_t n = (int64_t)lenF;
  if (n <= 0) return initSum;
  if (offF < 0 || !simd_check_fuel_and_range(ctx, n, (uint64_t)offF, 8)) return 0.0;
  double *p = (double *)(ctx->scratchBase + (uint64_t)offF);
  double acc = initSum;
  int64_t i = 0;
  if (isfinite(maxV)) {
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
        __m128d e0 = simd_exp2(x0);
        __m128d e1 = simd_exp2(x1);
        _mm_storeu_pd(p + i, e0);
        _mm_storeu_pd(p + i + 2, e1);
        vsum0 = _mm_add_pd(vsum0, e0);
        vsum1 = _mm_add_pd(vsum1, e1);
      } else {
        for (int64_t k = i; k < i + 4; ++k) {
          double e = exp(p[k] - maxV);
          p[k] = e;
          acc += e;
        }
      }
    }
    _Alignas(16) double tmp[2];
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
        float64x2_t e0 = simd_exp2(x0);
        float64x2_t e1 = simd_exp2(x1);
        vst1q_f64(p + i, e0);
        vst1q_f64(p + i + 2, e1);
        vsum0 = vaddq_f64(vsum0, e0);
        vsum1 = vaddq_f64(vsum1, e1);
      } else {
        for (int64_t k = i; k < i + 4; ++k) {
          double e = exp(p[k] - maxV);
          p[k] = e;
          acc += e;
        }
      }
    }
    acc += vaddvq_f64(vaddq_f64(vsum0, vsum1));
#endif
  }
  for (; i < n; ++i) {
    double e = exp(p[i] - maxV);
    p[i] = e;
    acc += e;
  }
  return acc;
}

static double exo_h_simd_f64_entropy(ExoCtx *ctx, double offF, double sumV, double lenF, double initEnt) {
  int64_t n = (int64_t)lenF;
  if (n <= 0) return initEnt;
  if (offF < 0 || !simd_check_fuel_and_range(ctx, n, (uint64_t)offF, 8)) return 0.0;
  const double *a = (const double *)(ctx->scratchBase + (uint64_t)offF);
  double ent = initEnt;
  int64_t i = 0;
  if (sumV > 0.0 && isfinite(sumV)) {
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
        vacc0 = _mm_add_pd(vacc0, _mm_mul_pd(p0, simd_log2(p0)));
        vacc1 = _mm_add_pd(vacc1, _mm_mul_pd(p1, simd_log2(p1)));
      } else {
        for (int64_t k = i; k < i + 4; ++k) {
          double pv = a[k] / sumV;
          ent -= pv * log(pv);
        }
      }
    }
    _Alignas(16) double tmp[2];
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
        vacc0 = vfmaq_f64(vacc0, p0, simd_log2(p0));
        vacc1 = vfmaq_f64(vacc1, p1, simd_log2(p1));
      } else {
        for (int64_t k = i; k < i + 4; ++k) {
          double pv = a[k] / sumV;
          ent -= pv * log(pv);
        }
      }
    }
    ent -= vaddvq_f64(vaddq_f64(vacc0, vacc1));
#endif
  }
  for (; i < n; ++i) {
    double pv = a[i] / sumV;
    ent -= pv * log(pv);
  }
  return ent;
}

static void *const EXO_HELPER_TABLE[30] = {
  (void *)exo_h_frem,
  (void *)exo_h_fmin,
  (void *)exo_h_fmax,
  (void *)exo_h_round,
  (void *)exo_h_hypot,
  (void *)exo_h_sign,
  (void *)exo_h_clz32,
  (void *)exo_h_exp,
  (void *)exo_h_exp2,
  (void *)exo_h_log,
  (void *)exo_h_log2,
  (void *)exo_h_log10,
  (void *)exo_h_sin,
  (void *)exo_h_cos,
  (void *)exo_h_tan,
  (void *)exo_h_tanh,
  (void *)exo_h_pow,
  (void *)exo_h_atan2,
  (void *)exo_h_is_int,
  (void *)exo_h_is_safe_int,
  (void *)exo_h_arr_zero,
  (void *)exo_h_dyn_load,
  (void *)exo_h_dyn_store,
  (void *)exo_h_simd_u8_max,
  (void *)exo_h_simd_u8_sum,
  (void *)exo_h_simd_f64_sum,
  (void *)exo_h_simd_f64_dot,
  (void *)exo_h_simd_u8_xor,
  (void *)exo_h_simd_f64_exp_sub_max,
  (void *)exo_h_simd_f64_entropy
};

// ============================================================================
// 3. EXOJ Verifier, W^X Executable Mapper & Timed Runner
// ============================================================================
typedef struct ExoJitResult {
  bool ok;
  const char *stage;
  char error[192];
  double value;
  uint32_t trapCode;
  int64_t fuelUsed;
  double mapMs;
  double runUs;
  size_t mappedBytes;
  uint32_t scratchBytes;
  uint8_t archCode;
} ExoJitResult;

static uint32_t rd_u32le(const uint8_t *p) {
  return (uint32_t)p[0]
       | ((uint32_t)p[1] << 8)
       | ((uint32_t)p[2] << 16)
       | ((uint32_t)p[3] << 24);
}

static uint32_t fnv1a_32(const uint8_t *buf, size_t len) {
  uint32_t h = 2166136261u;
  for (size_t i = 0; i < len; ++i) {
    h ^= (uint32_t)buf[i];
    h *= 16777619u;
  }
  return h;
}

static double now_sec(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

static ExoJitResult exo_run_exoj(
    const uint8_t *data, size_t len,
    int iters, int warmup, int64_t fuelBudget, uint32_t maxMem, uint32_t maxDepth) {
  ExoJitResult out;
  memset(&out, 0, sizeof(out));
  out.stage = "verify";

  if (!data || len < 24 || memcmp(data, "EXOJ", 4) != 0) {
    snprintf(out.error, sizeof(out.error), "Invalid EXOJ header");
    return out;
  }

  uint8_t arch = data[4];
  uint32_t entryOff = rd_u32le(data + 8);
  uint32_t codeLen = rd_u32le(data + 12);
  uint32_t staticMem = rd_u32le(data + 16);
  uint32_t expectedChk = rd_u32le(data + 20);
  out.archCode = arch;

  if (codeLen == 0 || 24u + (size_t)codeLen != len || entryOff >= codeLen) {
    snprintf(out.error, sizeof(out.error), "Malformed EXOJ code size or entryOffset");
    return out;
  }

#if defined(EXO_ARCH_X64)
  if (arch != 1 && arch != 2) {
    snprintf(out.error, sizeof(out.error), "EXOJ arch=%u unsupported on x86-64 host", (unsigned)arch);
    return out;
  }
  if (arch == 2) {
    __builtin_cpu_init();
    if (!__builtin_cpu_supports("avx")) {
      snprintf(out.error, sizeof(out.error), "EXOJ requires AVX but host CPU lacks AVX");
      return out;
    }
  }
#elif defined(EXO_ARCH_A64)
  if (arch != 3 || (entryOff & 3u) != 0 || (codeLen & 3u) != 0) {
    snprintf(out.error, sizeof(out.error), "EXOJ arch=%u unsupported or unaligned on ARM64 host", (unsigned)arch);
    return out;
  }
#endif

  if (staticMem > maxMem) {
    out.trapCode = TRAP_OUT_OF_MEMORY;
    snprintf(out.error, sizeof(out.error), "Static memory %u exceeds --max-mem %u", staticMem, maxMem);
    return out;
  }

  uint32_t actualChk = fnv1a_32(data + 24, codeLen);
  if (actualChk != expectedChk) {
    snprintf(out.error, sizeof(out.error), "EXOJ FNV-1a checksum mismatch (expected 0x%08x, got 0x%08x)", expectedChk, actualChk);
    return out;
  }

  // W^X Executable Memory Mapping
  double t0 = now_sec();
  long pageSize = sysconf(_SC_PAGESIZE);
  if (pageSize <= 0) pageSize = 4096;
  size_t mapLen = ((size_t)codeLen + (size_t)pageSize - 1) & ~((size_t)pageSize - 1);

#if defined(__APPLE__)
  void *mem = mmap(NULL, mapLen, PROT_READ | PROT_WRITE | PROT_EXEC,
                   MAP_PRIVATE | MAP_ANON | MAP_JIT, -1, 0);
  if (mem == MAP_FAILED) {
    out.stage = "map";
    snprintf(out.error, sizeof(out.error), "mmap(MAP_JIT) failed");
    return out;
  }
  pthread_jit_write_protect_np(0);
  memcpy(mem, data + 24, codeLen);
  pthread_jit_write_protect_np(1);
  sys_icache_invalidate(mem, codeLen);
#else
  void *mem = mmap(NULL, mapLen, PROT_READ | PROT_WRITE,
                   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (mem == MAP_FAILED) {
    out.stage = "map";
    snprintf(out.error, sizeof(out.error), "mmap(RW) failed");
    return out;
  }
  memcpy(mem, data + 24, codeLen);
  if (mprotect(mem, mapLen, PROT_READ | PROT_EXEC) != 0) {
    munmap(mem, mapLen);
    out.stage = "map";
    snprintf(out.error, sizeof(out.error), "mprotect(RX) failed");
    return out;
  }
  __builtin___clear_cache((char *)mem, (char *)mem + codeLen);
#endif
  double t1 = now_sec();
  out.mapMs = (t1 - t0) * 1e3;
  out.mappedBytes = codeLen;

  typedef double (*MainFn)(ExoCtx *);
  MainFn entry = (MainFn)((uint8_t *)mem + entryOff);

  uint32_t allocBytes = staticMem > 64u ? staticMem : 64u;
  uint8_t *arena = (uint8_t *)calloc(1, allocBytes);
  if (!arena) {
    munmap(mem, mapLen);
    out.stage = "alloc";
    snprintf(out.error, sizeof(out.error), "calloc scratch arena failed");
    return out;
  }
  out.scratchBytes = staticMem;

  ExoCtx ctx;
  ctx.scratchBase = arena;
  ctx.scratchCap = allocBytes;
  ctx.maxDepth = maxDepth;
  ctx.helpers = EXO_HELPER_TABLE;

  for (int w = 0; w < warmup; ++w) {
    ctx.fuel = fuelBudget;
    ctx.depth = (int32_t)maxDepth;
    ctx.trapCode = TRAP_NONE;
    entry(&ctx);
    if (ctx.trapCode != TRAP_NONE) break;
  }

  double val = 0.0;
  double r0 = now_sec();
  int runIters = iters > 0 ? iters : 1;
  for (int i = 0; i < runIters; ++i) {
    ctx.fuel = fuelBudget;
    ctx.depth = (int32_t)maxDepth;
    ctx.trapCode = TRAP_NONE;
    val = entry(&ctx);
    if (ctx.trapCode != TRAP_NONE) break;
  }
  double r1 = now_sec();

  free(arena);
  munmap(mem, mapLen);

  out.trapCode = ctx.trapCode;
  int64_t used = fuelBudget - ctx.fuel;
  out.fuelUsed = (ctx.trapCode == TRAP_OUT_OF_FUEL && used > fuelBudget) ? fuelBudget : used;
  out.value = val;
  out.runUs = ((r1 - r0) * 1e6) / (double)runIters;
  out.ok = (ctx.trapCode == TRAP_NONE);
  if (!out.ok) {
    out.stage = "trap";
    snprintf(out.error, sizeof(out.error), "Deterministic runtime trap: %s", exo_trap_name(ctx.trapCode));
  }
  return out;
}

static void exo_print_result_json(FILE *fp, const ExoJitResult *r) {
#if defined(EXO_ARCH_X64)
  const char *arch = (r->archCode == 2) ? "x86_64-avx" : "x86_64-sse2";
#else
  const char *arch = "arm64";
#endif
#if defined(__APPLE__)
  const char *osName = "darwin";
#else
  const char *osName = "linux";
#endif
  if (r->ok) {
    fprintf(fp, "{\"status\":\"completed\",\"backend\":\"pure-verin-jit\",\"arch\":\"%s\",\"os\":\"%s\",",
            arch, osName);
    if (isnan(r->value)) fprintf(fp, "\"value\":\"NaN\"");
    else if (isinf(r->value)) fprintf(fp, "\"value\":\"%s\"", r->value > 0 ? "Infinity" : "-Infinity");
    else fprintf(fp, "\"value\":%.15g", r->value);
    fprintf(fp, ",\"fuelUsed\":%lld,\"mapMs\":%.6f,\"runUs\":%.6f,\"mappedBytes\":%zu,\"scratchBytesUsed\":%u}\n",
            (long long)r->fuelUsed, r->mapMs, r->runUs, r->mappedBytes, r->scratchBytes);
  } else {
    fprintf(fp, "{\"status\":\"faulted\",\"backend\":\"pure-verin-jit\",\"arch\":\"%s\",\"os\":\"%s\","
                "\"stage\":\"%s\",\"kind\":\"%s\",\"message\":\"%s\",\"fuelUsed\":%lld}\n",
            arch, osName, r->stage ? r->stage : "error",
            r->trapCode != TRAP_NONE ? exo_trap_name(r->trapCode) : "JitError",
            r->error, (long long)r->fuelUsed);
  }
}

static int hex_val(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

static uint8_t *exo_hex_to_bytes(const char *hex, size_t hexLen, size_t *outLen) {
  uint8_t *buf = (uint8_t *)malloc(hexLen / 2 + 1);
  if (!buf) { *outLen = 0; return NULL; }
  size_t n = 0;
  for (size_t i = 0; i + 1 < hexLen; ) {
    int hi = hex_val(hex[i]);
    if (hi < 0) { ++i; continue; }
    int lo = hex_val(hex[i + 1]);
    if (lo < 0) break;
    buf[n++] = (uint8_t)((hi << 4) | lo);
    i += 2;
  }
  *outLen = n;
  return buf;
}

#ifndef EXO_JIT_AS_LIBRARY
static uint8_t *read_all_stream(FILE *fp, size_t *outLen) {
  size_t cap = 4096, len = 0;
  uint8_t *buf = (uint8_t *)malloc(cap);
  if (!buf) { *outLen = 0; return NULL; }
  for (;;) {
    if (len + 4096 > cap) {
      cap *= 2;
      uint8_t *nb = (uint8_t *)realloc(buf, cap);
      if (!nb) { free(buf); *outLen = 0; return NULL; }
      buf = nb;
    }
    size_t r = fread(buf + len, 1, cap - len, fp);
    len += r;
    if (r == 0) break;
  }
  *outLen = len;
  return buf;
}

int main(int argc, char **argv) {
  bool stdioMode = false;
  bool hexInput = false;
  const char *inputPath = "-";
  int iters = 1;
  int warmup = 0;
  int64_t fuel = 100000000LL;
  uint32_t maxMem = 8u * 1024u * 1024u;
  uint32_t maxDepth = 512u;

  for (int i = 1; i < argc; ++i) {
    if (strcmp(argv[i], "--stdio") == 0) stdioMode = true;
    else if (strcmp(argv[i], "--hex") == 0) hexInput = true;
    else if (strcmp(argv[i], "--iters") == 0 && i + 1 < argc) { iters = atoi(argv[++i]); if (iters < 1) iters = 1; }
    else if (strcmp(argv[i], "--warmup") == 0 && i + 1 < argc) { warmup = atoi(argv[++i]); if (warmup < 0) warmup = 0; }
    else if (strcmp(argv[i], "--fuel") == 0 && i + 1 < argc) { fuel = atoll(argv[++i]); if (fuel < 1) fuel = 1; }
    else if (strcmp(argv[i], "--max-mem") == 0 && i + 1 < argc) { long long m = atoll(argv[++i]); maxMem = (uint32_t)(m < 4096 ? 4096 : m); }
    else if (strcmp(argv[i], "--max-depth") == 0 && i + 1 < argc) { int d = atoi(argv[++i]); maxDepth = (uint32_t)(d < 1 ? 1 : d); }
    else if (strcmp(argv[i], "-") == 0 || argv[i][0] != '-') inputPath = argv[i];
  }

  if (stdioMode) {
    char line[256];
    while (fgets(line, sizeof(line), stdin)) {
      if (strncmp(line, "QUIT", 4) == 0) break;
      if (strncmp(line, "RUN ", 4) == 0) {
        int rIters = 1, rWarm = 0;
        long long rFuel = 100000000LL;
        unsigned long long rMem = 8ULL * 1024 * 1024;
        unsigned int rDepth = 512;
        size_t rLen = 0;
        if (sscanf(line, "RUN %d %d %lld %llu %u %zu", &rIters, &rWarm, &rFuel, &rMem, &rDepth, &rLen) != 6) {
          fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad RUN header\"}\n", stdout);
          fflush(stdout);
          continue;
        }
        uint8_t *payload = (uint8_t *)malloc(rLen ? rLen : 1);
        if (rLen > 0 && fread(payload, 1, rLen, stdin) != rLen) {
          free(payload);
          fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Truncated EXOJ payload\"}\n", stdout);
          fflush(stdout);
          continue;
        }
        ExoJitResult res = exo_run_exoj(payload, rLen, rIters > 0 ? rIters : 1, rWarm > 0 ? rWarm : 0,
                                        rFuel, (uint32_t)rMem, rDepth);
        free(payload);
        exo_print_result_json(stdout, &res);
        fflush(stdout);
      }
    }
    return 0;
  }

  FILE *in = (strcmp(inputPath, "-") == 0) ? stdin : fopen(inputPath, "rb");
  if (!in) {
    fputs("{\"status\":\"faulted\",\"stage\":\"io\",\"message\":\"Cannot open input file\"}\n", stdout);
    return 1;
  }
  size_t rawLen = 0;
  uint8_t *raw = read_all_stream(in, &rawLen);
  if (in != stdin) fclose(in);

  uint8_t *data = raw;
  size_t dataLen = rawLen;
  if (hexInput && raw) {
    data = exo_hex_to_bytes((const char *)raw, rawLen, &dataLen);
    free(raw);
  }

  ExoJitResult res = exo_run_exoj(data, dataLen, iters, warmup, fuel, maxMem, maxDepth);
  free(data);
  exo_print_result_json(stdout, &res);
  return res.ok ? 0 : 1;
}
#endif

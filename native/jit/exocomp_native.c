// Exocomp Standalone Pure-Verin + C11 Native Runtime & CLI (`exocomp-native`)
//
// Fuses:
//   1. `dist/libexocomp.a` (Verin 0.9.0 native archive, caps: none, ambientSyscalls: 0)
//      -> TS/JS parser, security gate, Type Sidecar, `dyn` Bytecode VM, `.exoc` snapshots,
//         AND the 100% Pure-Verin JIT (`exo_ir` -> `exo_ssa` -> `exo_regalloc` -> `exo_emit_x64`/`a64` -> `EXOJ`)
//   2. `exocomp_jit.c` (tiny plain-C11 W^X trampoline + 30-entry SIMD/libm helper table)
//
// ZERO Node.js. ZERO C++. ZERO TPDE. ZERO LLVM. ZERO libstdc++/libc++.

#define EXO_JIT_AS_LIBRARY 1
#include "exocomp_jit.c"
#include "exocomp.h"

static const char *verin_str_ptr(VerinVal v, size_t *outLen) {
  if ((v & VERIN_TAG_MASK) != VERIN_TAG_STR) { *outLen = 0; return ""; }
  const VerinStr *s = (const VerinStr *)(uintptr_t)(v & VERIN_PTR_MASK);
  if (!s || !s->ptr) { *outLen = 0; return ""; }
  *outLen = s->len;
  return s->ptr;
}

static bool json_find_str(const char *json, size_t jsonLen, const char *key,
                          const char **valStart, size_t *valLen) {
  char pat[64];
  int patLen = snprintf(pat, sizeof(pat), "\"%s\":\"", key);
  if (patLen <= 0 || (size_t)patLen >= sizeof(pat)) return false;
  for (size_t i = 0; i + (size_t)patLen <= jsonLen; ++i) {
    if (memcmp(json + i, pat, (size_t)patLen) == 0) {
      size_t s = i + (size_t)patLen;
      size_t e = s;
      while (e < jsonLen && json[e] != '"') {
        if (json[e] == '\\' && e + 1 < jsonLen) e += 2;
        else ++e;
      }
      *valStart = json + s;
      *valLen = e - s;
      return true;
    }
  }
  return false;
}

static bool json_has_true(const char *json, size_t jsonLen, const char *key) {
  char pat[64];
  int patLen = snprintf(pat, sizeof(pat), "\"%s\":true", key);
  if (patLen <= 0 || (size_t)patLen >= sizeof(pat)) return false;
  for (size_t i = 0; i + (size_t)patLen <= jsonLen; ++i) {
    if (memcmp(json + i, pat, (size_t)patLen) == 0) return true;
  }
  return false;
}

static bool json_has_rejected(const char *json, size_t jsonLen) {
  const char *needle = "\"status\":\"rejected\"";
  size_t nlen = strlen(needle);
  for (size_t i = 0; i + nlen <= jsonLen; ++i) {
    if (memcmp(json + i, needle, nlen) == 0) return true;
  }
  return false;
}

static const char *pick_exoj_target(const char *mode) {
#if defined(EXO_ARCH_A64)
  (void)mode;
  return "exoj-arm64";
#else
  if (strcmp(mode, "jit-sse2") == 0) return "exoj-x64-sse2";
  if (strcmp(mode, "jit-avx") == 0) return "exoj-x64-avx";
  if (strcmp(mode, "jit-avx2") == 0) return "exoj-x64-avx2";
  __builtin_cpu_init();
  if (__builtin_cpu_supports("avx2") && __builtin_cpu_supports("fma")) return "exoj-x64-avx2";
  return __builtin_cpu_supports("avx") ? "exoj-x64-avx" : "exoj-x64-sse2";
#endif
}

static char *read_file_text(const char *path, size_t *outLen) {
  FILE *f = fopen(path, "rb");
  if (!f) { *outLen = 0; return NULL; }
  fseek(f, 0, SEEK_END);
  long sz = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (sz < 0) { fclose(f); *outLen = 0; return NULL; }
  char *buf = (char *)malloc((size_t)sz + 1);
  if (!buf) { fclose(f); *outLen = 0; return NULL; }
  size_t rd = fread(buf, 1, (size_t)sz, f);
  fclose(f);
  buf[rd] = '\0';
  *outLen = rd;
  return buf;
}

static int run_eval(VerinMachine *m, const char *src, size_t srcLen,
                    const char *mode, bool strictMath, int iters, int warmup,
                    int64_t fuel, uint32_t maxMem, uint32_t maxDepth) {
  VerinRtHeader *hdr = (VerinRtHeader *)m;

  if (strcmp(mode, "dyn") != 0) {
    char tgtBuf[64];
    const char *baseTgt = pick_exoj_target(mode);
    snprintf(tgtBuf, sizeof(tgtBuf), "%s%s", baseTgt, strictMath ? "-strict" : "");
    const char *tgt = tgtBuf;
    verin_rt_reset_step(hdr);
    double t0 = now_sec();
    VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
    VerinVal vTgt = verin_str_lit(hdr, tgt, (uint32_t)strlen(tgt));
    VerinVal vOut = exocomp_view_aotCompileJs(m, vSrc, vTgt);
    double t1 = now_sec();
    double verinCompileMs = (t1 - t0) * 1e3;

    size_t jLen = 0;
    const char *jPtr = verin_str_ptr(vOut, &jLen);

    if (json_has_rejected(jPtr, jLen)) {
      fwrite(jPtr, 1, jLen, stdout);
      fputc('\n', stdout);
      verin_rt_reset_step(hdr);
      return 1;
    }

    if (json_has_true(jPtr, jLen, "ok")) {
      const char *hexPtr = NULL;
      size_t hexLen = 0;
      if (json_find_str(jPtr, jLen, "exojHex", &hexPtr, &hexLen)) {
        size_t binLen = 0;
        uint8_t *bin = exo_hex_to_bytes(hexPtr, hexLen, &binLen);
        verin_rt_reset_step(hdr);
        ExoJitResult jr = exo_run_exoj(bin, binLen, iters, warmup, fuel, maxMem, maxDepth);
        free(bin);
        if (jr.ok) {
#if defined(EXO_ARCH_X64)
          const char *arch = (jr.archCode == 4) ? "x86_64-avx2" : ((jr.archCode == 2) ? "x86_64-avx" : "x86_64-sse2");
#else
          const char *arch = "arm64";
#endif
#if defined(__APPLE__)
          const char *osName = "darwin";
#else
          const char *osName = "linux";
#endif
          printf("{\"status\":\"completed\",\"backend\":\"pure-verin-jit\",\"arch\":\"%s\",\"os\":\"%s\",", arch, osName);
          if (isnan(jr.value)) printf("\"value\":\"NaN\"");
          else if (isinf(jr.value)) printf("\"value\":\"%s\"", jr.value > 0 ? "Infinity" : "-Infinity");
          else printf("\"value\":%.15g", jr.value);
          printf(",\"fuelUsed\":%lld,\"verinCompileMs\":%.6f,\"mapMs\":%.6f,\"totalCompileMs\":%.6f,\"runUs\":%.6f,\"mappedBytes\":%zu,\"scratchBytesUsed\":%u}\n",
                 (long long)jr.fuelUsed, verinCompileMs, jr.mapMs, verinCompileMs + jr.mapMs, jr.runUs, jr.mappedBytes, jr.scratchBytes);
          return 0;
        }
        exo_print_result_json(stdout, &jr);
        return 1;
      }
    }
    verin_rt_reset_step(hdr);
    if (strcmp(mode, "jit") == 0 || strcmp(mode, "jit-sse2") == 0 || strcmp(mode, "jit-avx") == 0 || strcmp(mode, "jit-avx2") == 0) {
      fputs("{\"status\":\"rejected\",\"kind\":\"JitNotEligible\",\"message\":\"Script not eligible for pure-verin JIT; use --mode auto or --mode dyn\"}\n", stdout);
      return 1;
    }
  }

  // Fallback / explicit --mode dyn: run pure-Verin bytecode VM
  verin_rt_reset_step(hdr);
  VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
  VerinVal vRes = exocomp_view_evalJs(m, vSrc, (double)fuel, (double)maxMem);
  size_t rLen = 0;
  const char *rPtr = verin_str_ptr(vRes, &rLen);
  fwrite(rPtr, 1, rLen, stdout);
  fputc('\n', stdout);
  verin_rt_reset_step(hdr);
  return 0;
}

int main(int argc, char **argv) {
  const char *cmd = "eval";
  const char *mode = "auto";
  const char *inlineCode = NULL;
  const char *filePath = NULL;
  bool strictMath = false;
  int iters = 1;
  int warmup = 0;
  int64_t fuel = 100000000LL;
  uint32_t maxMem = 8u * 1024u * 1024u;
  uint32_t maxDepth = 512u;

  int i = 1;
  if (i < argc && (strcmp(argv[i], "run") == 0 || strcmp(argv[i], "eval") == 0 ||
                   strcmp(argv[i], "check") == 0 || strcmp(argv[i], "inspect") == 0)) {
    cmd = argv[i++];
  }
  for (; i < argc; ++i) {
    if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) mode = argv[++i];
    else if (strcmp(argv[i], "--strict-math") == 0) strictMath = true;
    else if (strcmp(argv[i], "-e") == 0 && i + 1 < argc) inlineCode = argv[++i];
    else if (strcmp(argv[i], "--iters") == 0 && i + 1 < argc) { iters = atoi(argv[++i]); if (iters < 1) iters = 1; }
    else if (strcmp(argv[i], "--warmup") == 0 && i + 1 < argc) { warmup = atoi(argv[++i]); if (warmup < 0) warmup = 0; }
    else if (strcmp(argv[i], "--fuel") == 0 && i + 1 < argc) { fuel = atoll(argv[++i]); if (fuel < 1) fuel = 1; }
    else if (strcmp(argv[i], "--max-mem") == 0 && i + 1 < argc) { long long mm = atoll(argv[++i]); maxMem = (uint32_t)(mm < 4096 ? 4096 : mm); }
    else if (strcmp(argv[i], "--max-depth") == 0 && i + 1 < argc) { int d = atoi(argv[++i]); maxDepth = (uint32_t)(d < 1 ? 1 : d); }
    else if (argv[i][0] != '-') filePath = argv[i];
  }

  size_t srcLen = 0;
  char *ownedSrc = NULL;
  const char *src = NULL;
  if (inlineCode) {
    src = inlineCode;
    srcLen = strlen(inlineCode);
  } else if (filePath) {
    ownedSrc = read_file_text(filePath, &srcLen);
    if (!ownedSrc) {
      fputs("{\"status\":\"faulted\",\"stage\":\"io\",\"message\":\"Cannot open source file\"}\n", stdout);
      return 1;
    }
    src = ownedSrc;
  } else {
    fputs("Usage: exocomp-native [eval|check|inspect] <file.ts|-e 'code'> [--mode auto|dyn|jit|jit-sse2|jit-avx|jit-avx2] [--strict-math]\n", stderr);
    return 2;
  }

  VerinMachine *m = exocomp_machine_new(0, 1);
  if (!m) {
    free(ownedSrc);
    fputs("{\"status\":\"faulted\",\"stage\":\"init\",\"message\":\"exocomp_machine_new failed\"}\n", stdout);
    return 1;
  }
  exocomp_machine_start(m);

  int rc = 0;
  if (strcmp(cmd, "check") == 0 || strcmp(cmd, "inspect") == 0) {
    VerinRtHeader *hdr = (VerinRtHeader *)m;
    verin_rt_reset_step(hdr);
    VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
    VerinVal vOut = (strcmp(cmd, "check") == 0) ? exocomp_view_checkJs(m, vSrc) : exocomp_view_inspectJs(m, vSrc);
    size_t rLen = 0;
    const char *rPtr = verin_str_ptr(vOut, &rLen);
    fwrite(rPtr, 1, rLen, stdout);
    fputc('\n', stdout);
    verin_rt_reset_step(hdr);
  } else {
    rc = run_eval(m, src, srcLen, mode, strictMath, iters, warmup, fuel, maxMem, maxDepth);
  }

  exocomp_machine_free(m);
  free(ownedSrc);
  return rc;
}

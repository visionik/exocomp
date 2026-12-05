// Exocomp Standalone Pure-Verin + C11 Native Runtime, CLI & Daemons (`exocomp-native`)
//
// Fuses:
//   1. `dist/libexocomp.a` (Verin native archive, caps: none, ambientSyscalls: 0)
//      -> TS/JS parser, security gate, Type Sidecar, `dyn` Bytecode VM, `.exoc` snapshots,
//         AND the 100% Pure-Verin JIT (`exo_ir` -> `exo_ssa` -> `exo_regalloc` -> `exo_emit_x64`/`a64` -> `EXOJ`)
//      -> Zero-copy `VerinBytesView` EXOJ handoff (zero JSON, zero hex, zero malloc on JIT path)
//   2. `exocomp_jit.c` (tiny plain-C11 W^X trampoline + SIMD/libm helper table)
//
// Modes: eval|run, check, inspect, snapshot, resume, --stdio (framed EVAL + NDJSON), --mcp (JSON-RPC 2.0)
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

static int pick_exoj_arch(const char *mode) {
#if defined(EXO_ARCH_A64)
  (void)mode;
  return 3; // ARCH_ARM64
#else
  if (strcmp(mode, "jit-sse2") == 0) return 1; // ARCH_X64_SSE2
  if (strcmp(mode, "jit-avx") == 0) return 2;  // ARCH_X64_AVX
  if (strcmp(mode, "jit-avx2") == 0) return 4; // ARCH_X64_AVX2
  __builtin_cpu_init();
  if (__builtin_cpu_supports("avx2") && __builtin_cpu_supports("fma")) return 4;
  return __builtin_cpu_supports("avx") ? 2 : 1;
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

// ---- Minimal C11 JSON helpers for --stdio NDJSON & --mcp JSON-RPC 2.0 ----
typedef struct StrBuf {
  char *data;
  size_t len;
  size_t cap;
} StrBuf;

static void sb_init(StrBuf *b, size_t cap) {
  b->cap = cap < 128 ? 128 : cap;
  b->len = 0;
  b->data = (char *)malloc(b->cap);
  if (b->data) b->data[0] = '\0';
}
static void sb_free(StrBuf *b) { free(b->data); b->data = NULL; b->len = b->cap = 0; }
static void sb_grow(StrBuf *b, size_t extra) {
  if (b->len + extra + 1 <= b->cap) return;
  size_t nc = b->cap * 2;
  while (nc < b->len + extra + 1) nc *= 2;
  char *nd = (char *)realloc(b->data, nc);
  if (nd) { b->data = nd; b->cap = nc; }
}
static void sb_append(StrBuf *b, const char *s, size_t n) {
  if (!b->data || n == 0) return;
  sb_grow(b, n);
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = '\0';
}
static void sb_puts(StrBuf *b, const char *s) { sb_append(b, s, strlen(s)); }
static void sb_put_escaped(StrBuf *b, const char *s, size_t n) {
  sb_append(b, "\"", 1);
  for (size_t i = 0; i < n; ++i) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"') sb_puts(b, "\\\"");
    else if (c == '\\') sb_puts(b, "\\\\");
    else if (c == '\n') sb_puts(b, "\\n");
    else if (c == '\r') sb_puts(b, "\\r");
    else if (c == '\t') sb_puts(b, "\\t");
    else if (c < 0x20) { char u[8]; snprintf(u, sizeof(u), "\\u%04x", c); sb_puts(b, u); }
    else { char ch = (char)c; sb_append(b, &ch, 1); }
  }
  sb_append(b, "\"", 1);
}

static const char *json_find_key(const char *s, size_t n, const char *key) {
  char pat[64];
  int pl = snprintf(pat, sizeof(pat), "\"%s\"", key);
  if (pl <= 0 || (size_t)pl >= sizeof(pat)) return NULL;
  for (size_t i = 0; i + (size_t)pl < n; ++i) {
    if (memcmp(s + i, pat, (size_t)pl) == 0) {
      size_t j = i + (size_t)pl;
      while (j < n && (s[j] == ' ' || s[j] == '\t')) ++j;
      if (j < n && s[j] == ':') {
        ++j;
        while (j < n && (s[j] == ' ' || s[j] == '\t')) ++j;
        return s + j;
      }
    }
  }
  return NULL;
}

static char *json_extract_str(const char *s, size_t n, const char *key, size_t *outLen) {
  const char *p = json_find_key(s, n, key);
  if (!p || p >= s + n || *p != '"') { if (outLen) *outLen = 0; return NULL; }
  ++p;
  StrBuf b; sb_init(&b, 64);
  while (p < s + n && *p != '"') {
    if (*p == '\\' && p + 1 < s + n) {
      ++p;
      char c = *p;
      if (c == 'n') c = '\n';
      else if (c == 'r') c = '\r';
      else if (c == 't') c = '\t';
      sb_append(&b, &c, 1);
      ++p;
    } else {
      sb_append(&b, p, 1);
      ++p;
    }
  }
  if (outLen) *outLen = b.len;
  return b.data;
}

static int64_t json_extract_int(const char *s, size_t n, const char *key, int64_t defVal) {
  const char *p = json_find_key(s, n, key);
  if (!p || p >= s + n) return defVal;
  if ((*p >= '0' && *p <= '9') || *p == '-') return strtoll(p, NULL, 10);
  return defVal;
}

static bool json_extract_bool(const char *s, size_t n, const char *key, bool defVal) {
  const char *p = json_find_key(s, n, key);
  if (!p || p >= s + n) return defVal;
  if (p + 4 <= s + n && memcmp(p, "true", 4) == 0) return true;
  if (p + 5 <= s + n && memcmp(p, "false", 5) == 0) return false;
  return defVal;
}

static void json_extract_id_raw(const char *s, size_t n, char *out, size_t outCap) {
  const char *p = json_find_key(s, n, "id");
  if (!p || p >= s + n) { snprintf(out, outCap, "null"); return; }
  size_t k = 0;
  if (*p == '"') {
    out[k++] = *p++;
    while (p < s + n && k + 2 < outCap) {
      out[k++] = *p;
      if (*p == '"' && p[-1] != '\\') { ++p; break; }
      ++p;
    }
    out[k] = '\0';
  } else {
    while (p < s + n && k + 1 < outCap && *p != ',' && *p != '}' && *p != ' ' && *p != '\r' && *p != '\n') {
      out[k++] = *p++;
    }
    out[k] = '\0';
    if (k == 0) snprintf(out, outCap, "null");
  }
}

static char *read_line_dyn(FILE *fp, size_t *outLen) {
  size_t cap = 512, len = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) { *outLen = 0; return NULL; }
  int ch;
  while ((ch = fgetc(fp)) != EOF) {
    if (ch == '\n') break;
    if (len + 2 >= cap) {
      cap *= 2;
      char *nb = (char *)realloc(buf, cap);
      if (!nb) { free(buf); *outLen = 0; return NULL; }
      buf = nb;
    }
    buf[len++] = (char)ch;
  }
  if (ch == EOF && len == 0) { free(buf); *outLen = 0; return NULL; }
  while (len > 0 && buf[len - 1] == '\r') --len;
  buf[len] = '\0';
  *outLen = len;
  return buf;
}

// ---- Core request dispatcher (returns heap-allocated compact JSON string) ----
static char *dispatch_eval_json(VerinMachine *m, const char *src, size_t srcLen,
                                const char *mode, bool strictMath, int iters, int warmup,
                                int64_t fuel, uint32_t maxMem, uint32_t maxDepth, int *outRc) {
  VerinRtHeader *hdr = (VerinRtHeader *)m;
  StrBuf out; sb_init(&out, 256);

  if (strcmp(mode, "dyn") != 0) {
    int archId = pick_exoj_arch(mode);
    verin_rt_reset_step(hdr);
    double t0 = now_sec();
    VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
    VerinBytesView bv = exocomp_view_compileExojBytes_bytes(
        m, vSrc, (double)archId, strictMath ? 1.0 : 0.0);
    double t1 = now_sec();
    double verinCompileMs = (t1 - t0) * 1e3;

    if (bv.len > 0 && bv.ptr && bv.ptr[0] == '{') {
      sb_append(&out, (const char *)bv.ptr, bv.len);
      verin_rt_reset_step(hdr);
      if (outRc) *outRc = 1;
      return out.data;
    }

    if (bv.len >= 24 && bv.ptr &&
        bv.ptr[0] == 'E' && bv.ptr[1] == 'X' && bv.ptr[2] == 'O' && bv.ptr[3] == 'J') {
      // Zero-copy EXOJ execution directly from Verin step arena (no JSON, no hex, no malloc)
      ExoJitResult jr = exo_run_exoj(bv.ptr, bv.len, iters, warmup, fuel, maxMem, maxDepth);
      verin_rt_reset_step(hdr);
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
      char tmp[512];
      if (jr.ok) {
        snprintf(tmp, sizeof(tmp), "{\"status\":\"completed\",\"backend\":\"pure-verin-jit\",\"arch\":\"%s\",\"os\":\"%s\",", arch, osName);
        sb_puts(&out, tmp);
        if (isnan(jr.value)) sb_puts(&out, "\"value\":\"NaN\"");
        else if (isinf(jr.value)) sb_puts(&out, jr.value > 0 ? "\"value\":\"Infinity\"" : "\"value\":\"-Infinity\"");
        else { snprintf(tmp, sizeof(tmp), "\"value\":%.15g", jr.value); sb_puts(&out, tmp); }
        snprintf(tmp, sizeof(tmp),
                 ",\"fuelUsed\":%lld,\"verinCompileMs\":%.6f,\"mapMs\":%.6f,\"totalCompileMs\":%.6f,\"runUs\":%.6f,\"mappedBytes\":%zu,\"scratchBytesUsed\":%u}",
                 (long long)jr.fuelUsed, verinCompileMs, jr.mapMs, verinCompileMs + jr.mapMs, jr.runUs, jr.mappedBytes, jr.scratchBytes);
        sb_puts(&out, tmp);
        if (outRc) *outRc = 0;
        return out.data;
      }
      const char *kind = jr.trapCode != 0 ? exo_trap_name(jr.trapCode) : "JitError";
      snprintf(tmp, sizeof(tmp), "{\"status\":\"faulted\",\"backend\":\"pure-verin-jit\",\"arch\":\"%s\",\"os\":\"%s\",\"stage\":\"%s\",\"kind\":\"%s\",\"message\":",
               arch, osName, jr.stage ? jr.stage : "exec", kind);
      sb_puts(&out, tmp);
      sb_put_escaped(&out, jr.error, strlen(jr.error));
      snprintf(tmp, sizeof(tmp), ",\"fuelUsed\":%lld}", (long long)jr.fuelUsed);
      sb_puts(&out, tmp);
      if (outRc) *outRc = 1;
      return out.data;
    }
    verin_rt_reset_step(hdr);
    if (strcmp(mode, "jit") == 0 || strcmp(mode, "jit-sse2") == 0 || strcmp(mode, "jit-avx") == 0 || strcmp(mode, "jit-avx2") == 0) {
      sb_puts(&out, "{\"status\":\"rejected\",\"kind\":\"JitNotEligible\",\"message\":\"Script not eligible for pure-verin JIT; use --mode auto or --mode dyn\"}");
      if (outRc) *outRc = 1;
      return out.data;
    }
  }

  // Fallback / explicit --mode dyn: run pure-Verin bytecode VM
  verin_rt_reset_step(hdr);
  hdr->fuel_limit = 2147483647;
  hdr->fuel_remaining = 2147483647;
  double t0 = now_sec();
  VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
  VerinVal vRes = exocomp_view_evalJs(m, vSrc, (double)fuel, (double)maxMem);
  double runUs = (now_sec() - t0) * 1e6;
  size_t rLen = 0;
  const char *rPtr = verin_str_ptr(vRes, &rLen);
  if (rLen >= 2 && rPtr[rLen - 1] == '}') {
    sb_append(&out, rPtr, rLen - 1);
    char tbuf[96];
    snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
    sb_puts(&out, tbuf);
  } else {
    sb_append(&out, rPtr, rLen);
  }
  verin_rt_reset_step(hdr);
  if (outRc) *outRc = 0;
  return out.data;
}

static char *dispatch_view_str(VerinMachine *m, const char *cmd, const char *src, size_t srcLen,
                               const char *resultsJson, int64_t fuel, uint32_t maxMem) {
  VerinRtHeader *hdr = (VerinRtHeader *)m;
  verin_rt_reset_step(hdr);
  VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
  VerinVal vOut;
  if (strcmp(cmd, "check") == 0) {
    vOut = exocomp_view_checkJs(m, vSrc);
  } else if (strcmp(cmd, "inspect") == 0) {
    vOut = exocomp_view_inspectJs(m, vSrc);
  } else if (strcmp(cmd, "snapshot") == 0) {
    const char *rj = resultsJson ? resultsJson : "[]";
    VerinVal vRes = verin_str_lit(hdr, rj, (uint32_t)strlen(rj));
    vOut = exocomp_view_snapshotJs(m, vSrc, vRes, (double)fuel, (double)maxMem);
  } else {
    const char *rj = resultsJson ? resultsJson : "[]";
    VerinVal vRes = verin_str_lit(hdr, rj, (uint32_t)strlen(rj));
    vOut = exocomp_view_resumeJs(m, vSrc, vRes, (double)fuel, (double)maxMem);
  }
  size_t rLen = 0;
  const char *rPtr = verin_str_ptr(vOut, &rLen);
  StrBuf out; sb_init(&out, rLen + 1);
  sb_append(&out, rPtr, rLen);
  verin_rt_reset_step(hdr);
  return out.data;
}

static void run_stdio_daemon(VerinMachine *m, bool defaultStrict) {
  size_t lineLen = 0;
  char *line = NULL;
  while ((line = read_line_dyn(stdin, &lineLen)) != NULL) {
    if (lineLen == 0) { free(line); continue; }
    if (strcmp(line, "QUIT") == 0) { free(line); break; }
    if (strncmp(line, "EVALX ", 6) == 0) {
      char rMode[32] = "auto";
      int rStrict = 0, rIters = 1, rWarm = 0;
      long long rFuel = 10000000LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      unsigned int rDepth = 512;
      size_t rLen = 0;
      if (sscanf(line, "EVALX %31s %d %d %d %lld %llu %u %zu",
                 rMode, &rStrict, &rIters, &rWarm, &rFuel, &rMem, &rDepth, &rLen) != 8) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad EVALX header\"}\n", stdout);
        fflush(stdout);
        free(line);
        continue;
      }
      char *payload = (char *)malloc(rLen + 1);
      size_t got = payload ? fread(payload, 1, rLen, stdin) : 0;
      if (payload) payload[got] = '\0';
      int rc = 0;
      char *res = dispatch_eval_json(m, payload ? payload : "", got, rMode, rStrict != 0,
                                     rIters < 1 ? 1 : rIters, rWarm < 0 ? 0 : rWarm,
                                     rFuel, (uint32_t)rMem, rDepth, &rc);
      fputs(res, stdout); fputc('\n', stdout); fflush(stdout);
      free(res); free(payload);
    } else if (strncmp(line, "EVALT ", 6) == 0) {
      long long rFuel = 10000000LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t cLen = 0, tLen = 0;
      if (sscanf(line, "EVALT %lld %llu %zu %zu", &rFuel, &rMem, &cLen, &tLen) != 4) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad EVALT header\"}\n", stdout);
        fflush(stdout);
        free(line);
        continue;
      }
      char *cBuf = (char *)malloc(cLen + 1);
      char *tBuf = (char *)malloc(tLen + 1);
      size_t cGot = cBuf ? fread(cBuf, 1, cLen, stdin) : 0;
      size_t tGot = tBuf ? fread(tBuf, 1, tLen, stdin) : 0;
      if (cBuf) cBuf[cGot] = '\0';
      if (tBuf) tBuf[tGot] = '\0';
      VerinRtHeader *hdr = (VerinRtHeader *)m;
      verin_rt_reset_step(hdr);
      hdr->fuel_limit = 2147483647;
      hdr->fuel_remaining = 2147483647;
      double t0 = now_sec();
      VerinVal vSrc = verin_str_lit(hdr, cBuf ? cBuf : "", (uint32_t)cGot);
      VerinVal vTools = verin_str_lit(hdr, tBuf ? tBuf : "[]", (uint32_t)tGot);
      VerinVal vRes = exocomp_view_evalWithTools(m, vSrc, vTools, (double)rFuel, (double)rMem);
      double runUs = (now_sec() - t0) * 1e6;
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(vRes, &rLen);
      StrBuf out; sb_init(&out, rLen + 96);
      if (rLen >= 2 && rPtr[rLen - 1] == '}') {
        sb_append(&out, rPtr, rLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, rPtr, rLen);
      }
      verin_rt_reset_step(hdr);
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(cBuf); free(tBuf);
    } else if (strncmp(line, "EVAL ", 5) == 0) {
      char rMode[32] = "auto";
      int rIters = 1, rWarm = 0;
      long long rFuel = 10000000LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      unsigned int rDepth = 512;
      size_t rLen = 0;
      if (sscanf(line, "EVAL %31s %d %d %lld %llu %u %zu",
                 rMode, &rIters, &rWarm, &rFuel, &rMem, &rDepth, &rLen) != 7) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad EVAL header\"}\n", stdout);
        fflush(stdout);
        free(line);
        continue;
      }
      char *payload = (char *)malloc(rLen + 1);
      size_t got = payload ? fread(payload, 1, rLen, stdin) : 0;
      if (payload) payload[got] = '\0';
      int rc = 0;
      char *res = dispatch_eval_json(m, payload ? payload : "", got, rMode, defaultStrict,
                                     rIters < 1 ? 1 : rIters, rWarm < 0 ? 0 : rWarm,
                                     rFuel, (uint32_t)rMem, rDepth, &rc);
      fputs(res, stdout); fputc('\n', stdout); fflush(stdout);
      free(res); free(payload);
    } else if (line[0] == '{') {
      size_t opLen = 0, codeLen = 0, modeLen = 0, resLen = 0, snapLen = 0;
      char *op = json_extract_str(line, lineLen, "op", &opLen);
      char *code = json_extract_str(line, lineLen, "code", &codeLen);
      char *rMode = json_extract_str(line, lineLen, "mode", &modeLen);
      char *results = json_extract_str(line, lineLen, "results", &resLen);
      char *snap = json_extract_str(line, lineLen, "snapshotHex", &snapLen);
      int64_t rFuel = json_extract_int(line, lineLen, "fuel", 10000000LL);
      uint32_t rMem = (uint32_t)json_extract_int(line, lineLen, "maxMem", 8LL * 1024 * 1024);
      bool rStrict = json_extract_bool(line, lineLen, "strictMath", defaultStrict);
      const char *opS = op ? op : "eval";
      char *res = NULL;
      if (strcmp(opS, "check") == 0 || strcmp(opS, "inspect") == 0 || strcmp(opS, "snapshot") == 0) {
        res = dispatch_view_str(m, opS, code ? code : "", codeLen, results, rFuel, rMem);
      } else if (strcmp(opS, "resume") == 0) {
        res = dispatch_view_str(m, "resume", snap ? snap : "", snapLen, results, rFuel, rMem);
      } else {
        int rc = 0;
        res = dispatch_eval_json(m, code ? code : "", codeLen, (rMode && modeLen > 0) ? rMode : "auto",
                                 rStrict, 1, 0, rFuel, rMem, 512u, &rc);
      }
      fputs(res, stdout); fputc('\n', stdout); fflush(stdout);
      free(res); free(op); free(code); free(rMode); free(results); free(snap);
    }
    free(line);
  }
}

static void run_mcp_daemon(VerinMachine *m, bool defaultStrict) {
  size_t lineLen = 0;
  char *line = NULL;
  while ((line = read_line_dyn(stdin, &lineLen)) != NULL) {
    if (lineLen == 0) { free(line); continue; }
    size_t methLen = 0;
    char *method = json_extract_str(line, lineLen, "method", &methLen);
    char idRaw[64];
    json_extract_id_raw(line, lineLen, idRaw, sizeof(idRaw));
    if (method && strcmp(method, "notifications/initialized") == 0) {
      free(method); free(line); continue;
    }
    if (method && strcmp(method, "initialize") == 0) {
      printf("{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"exocomp-native\",\"version\":\"0.1.0\"}}}\n", idRaw);
      fflush(stdout);
    } else if (method && strcmp(method, "tools/list") == 0) {
      printf("{\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"tools\":["
             "{\"name\":\"exocomp_eval\",\"description\":\"Execute TypeScript/JavaScript inside Exocomp zero-cap sandbox (pure-Verin JIT + dyn VM)\","
             "\"inputSchema\":{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\"},\"mode\":{\"type\":\"string\"},\"strictMath\":{\"type\":\"boolean\"},\"fuel\":{\"type\":\"number\"}},\"required\":[\"code\"]}},"
             "{\"name\":\"exocomp_check\",\"description\":\"Static syntax, security gate, and host tool manifest check\","
             "\"inputSchema\":{\"type\":\"object\",\"properties\":{\"code\":{\"type\":\"string\"}},\"required\":[\"code\"]}}"
             "]}}\n", idRaw);
      fflush(stdout);
    } else if (method && strcmp(method, "tools/call") == 0) {
      size_t nameLen = 0, codeLen = 0, modeLen = 0;
      char *name = json_extract_str(line, lineLen, "name", &nameLen);
      char *code = json_extract_str(line, lineLen, "code", &codeLen);
      char *rMode = json_extract_str(line, lineLen, "mode", &modeLen);
      int64_t rFuel = json_extract_int(line, lineLen, "fuel", 10000000LL);
      bool rStrict = json_extract_bool(line, lineLen, "strictMath", defaultStrict);
      int rc = 0;
      char *res = (name && strcmp(name, "exocomp_check") == 0)
          ? dispatch_view_str(m, "check", code ? code : "", codeLen, NULL, rFuel, 8u * 1024u * 1024u)
          : dispatch_eval_json(m, code ? code : "", codeLen, (rMode && modeLen > 0) ? rMode : "auto",
                               rStrict, 1, 0, rFuel, 8u * 1024u * 1024u, 512u, &rc);
      bool isErr = strstr(res, "\"status\":\"completed\"") == NULL && strstr(res, "\"status\":\"suspended\"") == NULL;
      StrBuf resp; sb_init(&resp, strlen(res) + 128);
      sb_puts(&resp, "{\"jsonrpc\":\"2.0\",\"id\":"); sb_puts(&resp, idRaw);
      sb_puts(&resp, ",\"result\":{\"content\":[{\"type\":\"text\",\"text\":");
      sb_put_escaped(&resp, res, strlen(res));
      sb_puts(&resp, "}],\"isError\":"); sb_puts(&resp, isErr ? "true" : "false");
      sb_puts(&resp, "}}\n");
      fwrite(resp.data, 1, resp.len, stdout); fflush(stdout);
      sb_free(&resp); free(res); free(name); free(code); free(rMode);
    } else if (strcmp(idRaw, "null") != 0) {
      printf("{\"jsonrpc\":\"2.0\",\"id\":%s,\"error\":{\"code\":-32601,\"message\":\"Method not found\"}}\n", idRaw);
      fflush(stdout);
    }
    free(method);
    free(line);
  }
}

int main(int argc, char **argv) {
  const char *cmd = "eval";
  const char *mode = "auto";
  const char *inlineCode = NULL;
  const char *filePath = NULL;
  const char *resultsJson = "[]";
  bool strictMath = false;
  bool stdioMode = false;
  bool mcpMode = false;
  int iters = 1;
  int warmup = 0;
  int64_t fuel = 100000000LL;
  uint32_t maxMem = 8u * 1024u * 1024u;
  uint32_t maxDepth = 512u;

  int i = 1;
  if (i < argc && (strcmp(argv[i], "run") == 0 || strcmp(argv[i], "eval") == 0 ||
                   strcmp(argv[i], "check") == 0 || strcmp(argv[i], "inspect") == 0 ||
                   strcmp(argv[i], "snapshot") == 0 || strcmp(argv[i], "resume") == 0)) {
    cmd = argv[i++];
  }
  for (; i < argc; ++i) {
    if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) mode = argv[++i];
    else if (strcmp(argv[i], "--strict-math") == 0) strictMath = true;
    else if (strcmp(argv[i], "--stdio") == 0) stdioMode = true;
    else if (strcmp(argv[i], "--mcp") == 0) mcpMode = true;
    else if (strcmp(argv[i], "--results") == 0 && i + 1 < argc) resultsJson = argv[++i];
    else if (strcmp(argv[i], "-e") == 0 && i + 1 < argc) inlineCode = argv[++i];
    else if (strcmp(argv[i], "--iters") == 0 && i + 1 < argc) { iters = atoi(argv[++i]); if (iters < 1) iters = 1; }
    else if (strcmp(argv[i], "--warmup") == 0 && i + 1 < argc) { warmup = atoi(argv[++i]); if (warmup < 0) warmup = 0; }
    else if (strcmp(argv[i], "--fuel") == 0 && i + 1 < argc) { fuel = atoll(argv[++i]); if (fuel < 1) fuel = 1; }
    else if (strcmp(argv[i], "--max-mem") == 0 && i + 1 < argc) { long long mm = atoll(argv[++i]); maxMem = (uint32_t)(mm < 4096 ? 4096 : mm); }
    else if (strcmp(argv[i], "--max-depth") == 0 && i + 1 < argc) { int d = atoi(argv[++i]); maxDepth = (uint32_t)(d < 1 ? 1 : d); }
    else if (argv[i][0] != '-') filePath = argv[i];
  }

  VerinMachine *m = exocomp_machine_new(2147483647, 1);
  if (!m) {
    fputs("{\"status\":\"faulted\",\"stage\":\"init\",\"message\":\"exocomp_machine_new failed\"}\n", stdout);
    return 1;
  }
  exocomp_machine_start(m);

  if (mcpMode) {
    run_mcp_daemon(m, strictMath);
    exocomp_machine_free(m);
    return 0;
  }
  if (stdioMode) {
    run_stdio_daemon(m, strictMath);
    exocomp_machine_free(m);
    return 0;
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
      if (strcmp(cmd, "resume") == 0) {
        src = filePath;
        srcLen = strlen(filePath);
      } else {
        exocomp_machine_free(m);
        fputs("{\"status\":\"faulted\",\"stage\":\"io\",\"message\":\"Cannot open source file\"}\n", stdout);
        return 1;
      }
    } else {
      src = ownedSrc;
    }
  } else {
    exocomp_machine_free(m);
    fputs("Usage: exocomp-native [eval|run|check|inspect|snapshot|resume] <file.ts|-e 'code'> [--mode auto|dyn|jit|jit-sse2|jit-avx|jit-avx2] [--strict-math] | --stdio | --mcp\n", stderr);
    return 2;
  }

  int rc = 0;
  char *out = NULL;
  if (strcmp(cmd, "check") == 0 || strcmp(cmd, "inspect") == 0 ||
      strcmp(cmd, "snapshot") == 0 || strcmp(cmd, "resume") == 0) {
    out = dispatch_view_str(m, cmd, src, srcLen, resultsJson, fuel, maxMem);
  } else {
    out = dispatch_eval_json(m, src, srcLen, mode, strictMath, iters, warmup, fuel, maxMem, maxDepth, &rc);
  }
  fputs(out, stdout);
  fputc('\n', stdout);
  free(out);
  exocomp_machine_free(m);
  free(ownedSrc);
  return rc;
}

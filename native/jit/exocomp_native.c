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

static VerinVal verin_bytes_view_c(VerinRtHeader *hdr, const uint8_t *data, size_t len) {
  VerinVal s = verin_str_lit(hdr, (const char *)(data ? data : (const uint8_t *)""), (uint32_t)len);
  return verin_tbuf_view_str(hdr, s);
}

static VerinVal verin_str_copy_c(VerinRtHeader *hdr, const char *s, size_t len) {
  if (!s || len == 0) return verin_str_lit(hdr, "", 0);
  VerinVal b = verin_str_builder_new(hdr);
  b = verin_str_builder_push(hdr, b, verin_str_lit(hdr, s, (uint32_t)len));
  return verin_str_builder_str(hdr, b);
}

// ---- 32-entry in-process live CompiledScript LRU cache (zero EXOB decode, zero ROM rebuild, pre-verified) ----
#define EXO_BC_CACHE_SIZE 32
typedef struct ExoBcCacheEntry {
  uint64_t hash;
  uint64_t lastUse;
  char *src;
  size_t srcLen;
  VerinMachine *cm;
  VerinVal csVal;
} ExoBcCacheEntry;

static ExoBcCacheEntry g_bc_cache[EXO_BC_CACHE_SIZE];
static uint64_t g_bc_clock = 0;

static uint64_t fnv1a_64_src(const char *s, size_t n) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < n; ++i) {
    h ^= (uint8_t)s[i];
    h *= 1099511628211ULL;
  }
  return h;
}

static void bc_cache_free_slot(int i) {
  free(g_bc_cache[i].src);
  if (g_bc_cache[i].cm) {
    exocomp_machine_free(g_bc_cache[i].cm);
  }
  g_bc_cache[i].src = NULL;
  g_bc_cache[i].cm = NULL;
  g_bc_cache[i].csVal = 0;
  g_bc_cache[i].srcLen = 0;
  g_bc_cache[i].lastUse = 0;
  g_bc_cache[i].hash = 0;
}

static void bc_cache_free_all(void) {
  for (int i = 0; i < EXO_BC_CACHE_SIZE; ++i) {
    bc_cache_free_slot(i);
  }
}

static const ExoBcCacheEntry *bc_cache_lookup(const char *src, size_t srcLen, uint64_t h) {
  for (int i = 0; i < EXO_BC_CACHE_SIZE; ++i) {
    if (g_bc_cache[i].cm && g_bc_cache[i].hash == h && g_bc_cache[i].srcLen == srcLen &&
        (srcLen == 0 || memcmp(g_bc_cache[i].src, src, srcLen) == 0)) {
      g_bc_cache[i].lastUse = ++g_bc_clock;
      return &g_bc_cache[i];
    }
  }
  return NULL;
}

static const ExoBcCacheEntry *bc_cache_compile_and_insert(const char *src, size_t srcLen, uint64_t h,
                                                          char **errStrOut, size_t *errLenOut) {
  if (errStrOut) *errStrOut = NULL;
  if (errLenOut) *errLenOut = 0;
  VerinMachine *cm = exocomp_machine_new(2147483647, 1);
  if (!cm) return NULL;
  exocomp_machine_start(cm);
  VerinRtHeader *chdr = (VerinRtHeader *)cm;
  chdr->fuel_limit = 2147483647;
  chdr->fuel_remaining = 2147483647;
  VerinVal vSrc = verin_str_lit(chdr, src, (uint32_t)srcLen);
  VerinVal cs = exocomp_view_compileLiveScriptJs(cm, vSrc);
  if (exocomp_view_compiledScriptOkJs(cm, cs) == 0.0) {
    if (errStrOut && errLenOut) {
      VerinVal ev = exocomp_view_compiledScriptErrJs(cm, cs);
      size_t eLen = 0;
      const char *ePtr = verin_str_ptr(ev, &eLen);
      char *cp = (char *)malloc(eLen + 1);
      if (cp) {
        if (eLen > 0) memcpy(cp, ePtr, eLen);
        cp[eLen] = '\0';
        *errStrOut = cp;
        *errLenOut = eLen;
      }
    }
    exocomp_machine_free(cm);
    return NULL;
  }
  int slot = 0;
  uint64_t oldest = UINT64_MAX;
  for (int i = 0; i < EXO_BC_CACHE_SIZE; ++i) {
    if (!g_bc_cache[i].cm) { slot = i; break; }
    if (g_bc_cache[i].lastUse < oldest) { oldest = g_bc_cache[i].lastUse; slot = i; }
  }
  bc_cache_free_slot(slot);
  g_bc_cache[slot].src = (char *)malloc(srcLen + 1);
  if (!g_bc_cache[slot].src) {
    exocomp_machine_free(cm);
    return NULL;
  }
  if (srcLen > 0) memcpy(g_bc_cache[slot].src, src, srcLen);
  g_bc_cache[slot].src[srcLen] = '\0';
  g_bc_cache[slot].cm = cm;
  g_bc_cache[slot].csVal = cs;
  g_bc_cache[slot].hash = h;
  g_bc_cache[slot].srcLen = srcLen;
  g_bc_cache[slot].lastUse = ++g_bc_clock;
  return &g_bc_cache[slot];
}

// ---- 64-slot live resident native session table (zero EXOC v2 encode/decode between turns) ----
#define EXO_MAX_SESSIONS 64
typedef struct ExoLiveSession {
  bool active;
  VerinMachine *m;
  VerinVal stateVal;
  uint32_t maxMem;
  uint32_t turnsSinceCompact;
} ExoLiveSession;

static ExoLiveSession g_sessions[EXO_MAX_SESSIONS];

static int sess_alloc_slot(void) {
  for (int i = 0; i < EXO_MAX_SESSIONS; ++i) {
    if (!g_sessions[i].active) return i;
  }
  return -1;
}

static void sess_close_slot(int sid) {
  if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) return;
  if (g_sessions[sid].m) exocomp_machine_free(g_sessions[sid].m);
  g_sessions[sid].m = NULL;
  g_sessions[sid].stateVal = VERIN_NULL;
  g_sessions[sid].active = false;
  g_sessions[sid].turnsSinceCompact = 0;
}

static void live_sessions_free_all(void) {
  for (int i = 0; i < EXO_MAX_SESSIONS; ++i) sess_close_slot(i);
}

static bool sess_compact_slot(int sid) {
  if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) return false;
  ExoLiveSession *s = &g_sessions[sid];
  VerinRtHeader *hdr = (VerinRtHeader *)s->m;
  hdr->fuel_limit = 2147483647;
  hdr->fuel_remaining = 2147483647;
  VerinBytesView bv = exocomp_view_sessionSaveLiveJs_bytes(s->m, s->stateVal);
  if (bv.len < 80 || !bv.ptr) return false;
  uint8_t *copy = (uint8_t *)malloc(bv.len);
  if (!copy) return false;
  memcpy(copy, bv.ptr, bv.len);
  size_t copyLen = bv.len;
  verin_rt_reset_step(hdr);
  hdr->fuel_limit = 2147483647;
  hdr->fuel_remaining = 2147483647;
  VerinVal vBytes = verin_bytes_view_c(hdr, copy, copyLen);
  VerinVal restored = exocomp_view_sessionRestoreLiveJs(s->m, vBytes, (double)s->maxMem);
  free(copy);
  if (exocomp_view_sessionStateOkJs(s->m, restored) == 0.0) return false;
  s->stateVal = restored;
  s->turnsSinceCompact = 0;
  return true;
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

  // Fallback / explicit --mode dyn: run pure-Verin bytecode VM (with live pre-verified CompiledScript LRU cache)
  verin_rt_reset_step(hdr);
  hdr->fuel_limit = 2147483647;
  hdr->fuel_remaining = 2147483647;
  double t0 = now_sec();
  uint64_t srcHash = fnv1a_64_src(src, srcLen);
  const ExoBcCacheEntry *ce = bc_cache_lookup(src, srcLen, srcHash);
  if (!ce) {
    char *errStr = NULL;
    size_t errLen = 0;
    ce = bc_cache_compile_and_insert(src, srcLen, srcHash, &errStr, &errLen);
    if (!ce && errStr && errLen > 0) {
      double runUs = (now_sec() - t0) * 1e6;
      if (errLen >= 2 && errStr[errLen - 1] == '}') {
        sb_append(&out, errStr, errLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, errStr, errLen);
      }
      free(errStr);
      verin_rt_reset_step(hdr);
      if (outRc) *outRc = 0;
      return out.data;
    }
    free(errStr);
  }
  VerinVal vRes;
  if (ce) {
    VerinVal vEmpty = verin_str_lit(hdr, "", 0);
    vRes = exocomp_view_evalLiveScriptJs(m, ce->csVal, vEmpty, (double)fuel, (double)maxMem);
  } else {
    VerinVal vSrc = verin_str_lit(hdr, src, (uint32_t)srcLen);
    vRes = exocomp_view_evalJs(m, vSrc, (double)fuel, (double)maxMem);
  }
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
      const char *cStr = cBuf ? cBuf : "";
      uint64_t srcHash = fnv1a_64_src(cStr, cGot);
      const ExoBcCacheEntry *ce = bc_cache_lookup(cStr, cGot, srcHash);
      StrBuf out; sb_init(&out, 256);
      bool handledErr = false;
      if (!ce) {
        char *errStr = NULL;
        size_t errLen = 0;
        ce = bc_cache_compile_and_insert(cStr, cGot, srcHash, &errStr, &errLen);
        if (!ce && errStr && errLen > 0) {
          double runUs = (now_sec() - t0) * 1e6;
          if (errLen >= 2 && errStr[errLen - 1] == '}') {
            sb_append(&out, errStr, errLen - 1);
            char tbuf[96];
            snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
            sb_puts(&out, tbuf);
          } else {
            sb_append(&out, errStr, errLen);
          }
          handledErr = true;
        }
        free(errStr);
      }
      if (!handledErr) {
        VerinVal vTools = verin_str_lit(hdr, tBuf ? tBuf : "[]", (uint32_t)tGot);
        VerinVal vRes;
        if (ce) {
          vRes = exocomp_view_evalLiveScriptJs(m, ce->csVal, vTools, (double)rFuel, (double)rMem);
        } else {
          VerinVal vSrc = verin_str_lit(hdr, cStr, (uint32_t)cGot);
          vRes = exocomp_view_evalWithTools(m, vSrc, vTools, (double)rFuel, (double)rMem);
        }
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
      }
      verin_rt_reset_step(hdr);
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(cBuf); free(tBuf);
    } else if (strncmp(line, "SESS_CREATE ", 12) == 0) {
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t mLen = 0;
      if (sscanf(line, "SESS_CREATE %llu %zu", &rMem, &mLen) != 2) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_CREATE header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      char *mBuf = (char *)malloc(mLen + 1);
      size_t mGot = (mBuf && mLen > 0) ? fread(mBuf, 1, mLen, stdin) : 0;
      if (mBuf) mBuf[mGot] = '\0';
      int sid = sess_alloc_slot();
      if (sid < 0) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionLimit\",\"message\":\"Max concurrent sessions exceeded\"}\n", stdout);
        fflush(stdout); free(mBuf); free(line); continue;
      }
      VerinMachine *sm = exocomp_machine_new(2147483647, 1);
      exocomp_machine_start(sm);
      VerinRtHeader *shdr = (VerinRtHeader *)sm;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      VerinVal vMeta = (mBuf && mGot > 0) ? verin_str_copy_c(shdr, mBuf, mGot) : verin_str_lit(shdr, "null", 4);
      g_sessions[sid].active = true;
      g_sessions[sid].m = sm;
      g_sessions[sid].maxMem = (uint32_t)(rMem < 4096 ? 4096 : rMem);
      g_sessions[sid].turnsSinceCompact = 0;
      g_sessions[sid].stateVal = exocomp_view_sessionCreateLiveJs(sm, (double)g_sessions[sid].maxMem, vMeta);
      printf("{\"status\":\"completed\",\"sid\":%d}\n", sid);
      fflush(stdout);
      free(mBuf);
    } else if (strncmp(line, "SESS_EVAL ", 10) == 0) {
      int sid = -1;
      long long rFuel = 10000000LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t cLen = 0, tLen = 0;
      if (sscanf(line, "SESS_EVAL %d %lld %llu %zu %zu", &sid, &rFuel, &rMem, &cLen, &tLen) != 5) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_EVAL header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      char *cBuf = (char *)malloc(cLen + 1);
      char *tBuf = (char *)malloc(tLen + 1);
      size_t cGot = (cBuf && cLen > 0) ? fread(cBuf, 1, cLen, stdin) : 0;
      size_t tGot = (tBuf && tLen > 0) ? fread(tBuf, 1, tLen, stdin) : 0;
      if (cBuf) cBuf[cGot] = '\0';
      if (tBuf) tBuf[tGot] = '\0';
      if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}\n", stdout);
        fflush(stdout); free(cBuf); free(tBuf); free(line); continue;
      }
      ExoLiveSession *s = &g_sessions[sid];
      VerinRtHeader *shdr = (VerinRtHeader *)s->m;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      double t0 = now_sec();
      VerinVal vSrc = verin_str_lit(shdr, cBuf ? cBuf : "", (uint32_t)cGot);
      VerinVal vTools = verin_str_lit(shdr, tBuf ? tBuf : "[]", (uint32_t)tGot);
      VerinVal turn = exocomp_view_sessionEvalLiveJs(s->m, s->stateVal, vSrc, vTools, (double)rFuel, (double)rMem);
      double runUs = (now_sec() - t0) * 1e6;
      double ok = exocomp_view_sessionTurnOkJs(s->m, turn);
      VerinVal jv = exocomp_view_sessionTurnJsonJs(s->m, turn);
      if (ok != 0.0) {
        s->stateVal = exocomp_view_sessionTurnStateJs(s->m, turn);
        s->turnsSinceCompact++;
      }
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(jv, &rLen);
      StrBuf out; sb_init(&out, rLen + 96);
      if (rLen >= 2 && rPtr[rLen - 1] == '}') {
        sb_append(&out, rPtr, rLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, rPtr, rLen);
      }
      const char *rtEnv = getenv("EXOCOMP_ROUNDTRIP");
      if (ok != 0.0 && ((rtEnv && rtEnv[0] == '1') || s->turnsSinceCompact >= 256)) {
        sess_compact_slot(sid);
      }
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(cBuf); free(tBuf);
    } else if (strncmp(line, "SESS_EVAL_SLICE ", 16) == 0) {
      int sid = -1;
      long long rFuel = 10000000LL, rSlice = 0LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t cLen = 0, tLen = 0;
      if (sscanf(line, "SESS_EVAL_SLICE %d %lld %lld %llu %zu %zu", &sid, &rFuel, &rSlice, &rMem, &cLen, &tLen) != 6) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_EVAL_SLICE header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      char *cBuf = (char *)malloc(cLen + 1);
      char *tBuf = (char *)malloc(tLen + 1);
      size_t cGot = (cBuf && cLen > 0) ? fread(cBuf, 1, cLen, stdin) : 0;
      size_t tGot = (tBuf && tLen > 0) ? fread(tBuf, 1, tLen, stdin) : 0;
      if (cBuf) cBuf[cGot] = '\0';
      if (tBuf) tBuf[tGot] = '\0';
      if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}\n", stdout);
        fflush(stdout); free(cBuf); free(tBuf); free(line); continue;
      }
      ExoLiveSession *s = &g_sessions[sid];
      VerinRtHeader *shdr = (VerinRtHeader *)s->m;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      double t0 = now_sec();
      VerinVal vSrc = verin_str_lit(shdr, cBuf ? cBuf : "", (uint32_t)cGot);
      VerinVal vTools = verin_str_lit(shdr, tBuf ? tBuf : "", (uint32_t)tGot);
      VerinVal turn = exocomp_view_sessionEvalLiveSliceJs(s->m, s->stateVal, vSrc, vTools, (double)rFuel, (double)rSlice, (double)rMem);
      double runUs = (now_sec() - t0) * 1e6;
      double ok = exocomp_view_sessionTurnOkJs(s->m, turn);
      VerinVal jv = exocomp_view_sessionTurnJsonJs(s->m, turn);
      if (ok != 0.0) {
        s->stateVal = exocomp_view_sessionTurnStateJs(s->m, turn);
        s->turnsSinceCompact++;
      }
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(jv, &rLen);
      StrBuf out; sb_init(&out, rLen + 96);
      if (rLen >= 2 && rPtr[rLen - 1] == '}') {
        sb_append(&out, rPtr, rLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, rPtr, rLen);
      }
      const char *rtEnv = getenv("EXOCOMP_ROUNDTRIP");
      if (ok != 0.0 && ((rtEnv && rtEnv[0] == '1') || s->turnsSinceCompact >= 256)) {
        sess_compact_slot(sid);
      }
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(cBuf); free(tBuf);
    } else if (strncmp(line, "SESS_CALL ", 10) == 0) {
      int sid = -1;
      long long rFuel = 10000000LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t fLen = 0, aLen = 0, tLen = 0;
      if (sscanf(line, "SESS_CALL %d %lld %llu %zu %zu %zu", &sid, &rFuel, &rMem, &fLen, &aLen, &tLen) != 6) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_CALL header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      char *fBuf = (char *)malloc(fLen + 1);
      char *aBuf = (char *)malloc(aLen + 1);
      char *tBuf = (char *)malloc(tLen + 1);
      size_t fGot = (fBuf && fLen > 0) ? fread(fBuf, 1, fLen, stdin) : 0;
      size_t aGot = (aBuf && aLen > 0) ? fread(aBuf, 1, aLen, stdin) : 0;
      size_t tGot = (tBuf && tLen > 0) ? fread(tBuf, 1, tLen, stdin) : 0;
      if (fBuf) fBuf[fGot] = '\0';
      if (aBuf) aBuf[aGot] = '\0';
      if (tBuf) tBuf[tGot] = '\0';
      if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}\n", stdout);
        fflush(stdout); free(fBuf); free(aBuf); free(tBuf); free(line); continue;
      }
      ExoLiveSession *s = &g_sessions[sid];
      VerinRtHeader *shdr = (VerinRtHeader *)s->m;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      double t0 = now_sec();
      VerinVal vFn = verin_str_lit(shdr, fBuf ? fBuf : "", (uint32_t)fGot);
      VerinVal vArgs = verin_str_lit(shdr, (aBuf && aGot > 0) ? aBuf : "[]", (uint32_t)(aGot > 0 ? aGot : 2));
      VerinVal vTools = verin_str_lit(shdr, (tBuf && tGot > 0) ? tBuf : "[]", (uint32_t)(tGot > 0 ? tGot : 2));
      VerinVal turn = exocomp_view_sessionCallLiveJs(s->m, s->stateVal, vFn, vArgs, vTools, (double)rFuel, (double)rMem);
      double runUs = (now_sec() - t0) * 1e6;
      double ok = exocomp_view_sessionTurnOkJs(s->m, turn);
      VerinVal jv = exocomp_view_sessionTurnJsonJs(s->m, turn);
      if (ok != 0.0) {
        s->stateVal = exocomp_view_sessionTurnStateJs(s->m, turn);
        s->turnsSinceCompact++;
      }
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(jv, &rLen);
      StrBuf out; sb_init(&out, rLen + 96);
      if (rLen >= 2 && rPtr[rLen - 1] == '}') {
        sb_append(&out, rPtr, rLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, rPtr, rLen);
      }
      const char *rtEnv = getenv("EXOCOMP_ROUNDTRIP");
      if (ok != 0.0 && ((rtEnv && rtEnv[0] == '1') || s->turnsSinceCompact >= 256)) {
        sess_compact_slot(sid);
      }
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(fBuf); free(aBuf); free(tBuf);
    } else if (strncmp(line, "SESS_CALL_SLICE ", 16) == 0) {
      int sid = -1;
      long long rFuel = 10000000LL, rSlice = 0LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t fLen = 0, aLen = 0, tLen = 0;
      if (sscanf(line, "SESS_CALL_SLICE %d %lld %lld %llu %zu %zu %zu", &sid, &rFuel, &rSlice, &rMem, &fLen, &aLen, &tLen) != 7) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_CALL_SLICE header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      char *fBuf = (char *)malloc(fLen + 1);
      char *aBuf = (char *)malloc(aLen + 1);
      char *tBuf = (char *)malloc(tLen + 1);
      size_t fGot = (fBuf && fLen > 0) ? fread(fBuf, 1, fLen, stdin) : 0;
      size_t aGot = (aBuf && aLen > 0) ? fread(aBuf, 1, aLen, stdin) : 0;
      size_t tGot = (tBuf && tLen > 0) ? fread(tBuf, 1, tLen, stdin) : 0;
      if (fBuf) fBuf[fGot] = '\0';
      if (aBuf) aBuf[aGot] = '\0';
      if (tBuf) tBuf[tGot] = '\0';
      if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}\n", stdout);
        fflush(stdout); free(fBuf); free(aBuf); free(tBuf); free(line); continue;
      }
      ExoLiveSession *s = &g_sessions[sid];
      VerinRtHeader *shdr = (VerinRtHeader *)s->m;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      double t0 = now_sec();
      VerinVal vFn = verin_str_lit(shdr, fBuf ? fBuf : "", (uint32_t)fGot);
      VerinVal vArgs = verin_str_lit(shdr, (aBuf && aGot > 0) ? aBuf : "[]", (uint32_t)(aGot > 0 ? aGot : 2));
      VerinVal vTools = verin_str_lit(shdr, (tBuf && tGot > 0) ? tBuf : "", (uint32_t)tGot);
      VerinVal turn = exocomp_view_sessionCallLiveSliceJs(s->m, s->stateVal, vFn, vArgs, vTools, (double)rFuel, (double)rSlice, (double)rMem);
      double runUs = (now_sec() - t0) * 1e6;
      double ok = exocomp_view_sessionTurnOkJs(s->m, turn);
      VerinVal jv = exocomp_view_sessionTurnJsonJs(s->m, turn);
      if (ok != 0.0) {
        s->stateVal = exocomp_view_sessionTurnStateJs(s->m, turn);
        s->turnsSinceCompact++;
      }
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(jv, &rLen);
      StrBuf out; sb_init(&out, rLen + 96);
      if (rLen >= 2 && rPtr[rLen - 1] == '}') {
        sb_append(&out, rPtr, rLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, rPtr, rLen);
      }
      const char *rtEnv = getenv("EXOCOMP_ROUNDTRIP");
      if (ok != 0.0 && ((rtEnv && rtEnv[0] == '1') || s->turnsSinceCompact >= 256)) {
        sess_compact_slot(sid);
      }
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(fBuf); free(aBuf); free(tBuf);
    } else if (strncmp(line, "SESS_RESUME ", 12) == 0) {
      int sid = -1;
      long long rFuel = 0LL, rSlice = 0LL;
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t tLen = 0;
      if (sscanf(line, "SESS_RESUME %d %lld %lld %llu %zu", &sid, &rFuel, &rSlice, &rMem, &tLen) != 5) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_RESUME header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      char *tBuf = (char *)malloc(tLen + 1);
      size_t tGot = (tBuf && tLen > 0) ? fread(tBuf, 1, tLen, stdin) : 0;
      if (tBuf) tBuf[tGot] = '\0';
      if (sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}\n", stdout);
        fflush(stdout); free(tBuf); free(line); continue;
      }
      ExoLiveSession *s = &g_sessions[sid];
      VerinRtHeader *shdr = (VerinRtHeader *)s->m;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      double t0 = now_sec();
      VerinVal vTools = verin_str_lit(shdr, (tBuf && tGot > 0) ? tBuf : "", (uint32_t)tGot);
      VerinVal turn = exocomp_view_sessionResumeLiveJs(s->m, s->stateVal, vTools, (double)rFuel, (double)rSlice, (double)rMem);
      double runUs = (now_sec() - t0) * 1e6;
      double ok = exocomp_view_sessionTurnOkJs(s->m, turn);
      VerinVal jv = exocomp_view_sessionTurnJsonJs(s->m, turn);
      if (ok != 0.0) {
        s->stateVal = exocomp_view_sessionTurnStateJs(s->m, turn);
        s->turnsSinceCompact++;
      }
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(jv, &rLen);
      StrBuf out; sb_init(&out, rLen + 96);
      if (rLen >= 2 && rPtr[rLen - 1] == '}') {
        sb_append(&out, rPtr, rLen - 1);
        char tbuf[96];
        snprintf(tbuf, sizeof(tbuf), ",\"backend\":\"dyn-native\",\"runUs\":%.3f}", runUs);
        sb_puts(&out, tbuf);
      } else {
        sb_append(&out, rPtr, rLen);
      }
      const char *rtEnv = getenv("EXOCOMP_ROUNDTRIP");
      if (ok != 0.0 && ((rtEnv && rtEnv[0] == '1') || s->turnsSinceCompact >= 256)) {
        sess_compact_slot(sid);
      }
      fputs(out.data, stdout); fputc('\n', stdout); fflush(stdout);
      sb_free(&out); free(tBuf);
    } else if (strncmp(line, "SESS_VERIFY ", 12) == 0) {
      size_t bLen = 0;
      if (sscanf(line, "SESS_VERIFY %zu", &bLen) != 1) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_VERIFY header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      uint8_t *bBuf = (uint8_t *)malloc(bLen > 0 ? bLen : 1);
      size_t bGot = (bBuf && bLen > 0) ? fread(bBuf, 1, bLen, stdin) : 0;
      VerinRtHeader *hdr = (VerinRtHeader *)m;
      verin_rt_reset_step(hdr);
      hdr->fuel_limit = 2147483647; hdr->fuel_remaining = 2147483647;
      VerinVal vBytes = verin_bytes_view_c(hdr, bBuf, bGot);
      VerinVal vRes = exocomp_view_sessionVerifyJs(m, vBytes);
      size_t rLen = 0;
      const char *rPtr = verin_str_ptr(vRes, &rLen);
      fwrite(rPtr, 1, rLen, stdout); fputc('\n', stdout); fflush(stdout);
      verin_rt_reset_step(hdr);
      free(bBuf);
    } else if (strncmp(line, "SESS_SAVE ", 10) == 0) {
      int sid = -1;
      if (sscanf(line, "SESS_SAVE %d", &sid) != 1 || sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("ERR Invalid session id\n", stdout); fflush(stdout); free(line); continue;
      }
      ExoLiveSession *s = &g_sessions[sid];
      VerinRtHeader *shdr = (VerinRtHeader *)s->m;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      VerinBytesView bv = exocomp_view_sessionSaveLiveJs_bytes(s->m, s->stateVal);
      printf("BYTES %u\n", (unsigned)bv.len);
      if (bv.len > 0 && bv.ptr) fwrite(bv.ptr, 1, bv.len, stdout);
      fflush(stdout);
    } else if (strncmp(line, "SESS_RESTORE ", 13) == 0) {
      unsigned long long rMem = 8ULL * 1024 * 1024;
      size_t bLen = 0;
      if (sscanf(line, "SESS_RESTORE %llu %zu", &rMem, &bLen) != 2) {
        fputs("{\"status\":\"faulted\",\"stage\":\"protocol\",\"message\":\"Bad SESS_RESTORE header\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      uint8_t *bBuf = (uint8_t *)malloc(bLen > 0 ? bLen : 1);
      size_t bGot = (bBuf && bLen > 0) ? fread(bBuf, 1, bLen, stdin) : 0;
      int sid = sess_alloc_slot();
      if (sid < 0) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionLimit\",\"message\":\"Max concurrent sessions exceeded\"}\n", stdout);
        fflush(stdout); free(bBuf); free(line); continue;
      }
      VerinMachine *sm = exocomp_machine_new(2147483647, 1);
      exocomp_machine_start(sm);
      VerinRtHeader *shdr = (VerinRtHeader *)sm;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      VerinVal vBytes = verin_bytes_view_c(shdr, bBuf, bGot);
      VerinVal st = exocomp_view_sessionRestoreLiveJs(sm, vBytes, (double)rMem);
      if (exocomp_view_sessionStateOkJs(sm, st) == 0.0) {
        VerinVal ev = exocomp_view_sessionStateErrJs(sm, st);
        size_t eLen = 0;
        const char *ePtr = verin_str_ptr(ev, &eLen);
        StrBuf out; sb_init(&out, eLen + 96);
        sb_puts(&out, "{\"status\":\"rejected\",\"kind\":\"SnapshotError\",\"message\":");
        sb_put_escaped(&out, ePtr, eLen);
        sb_puts(&out, "}\n");
        fputs(out.data, stdout); fflush(stdout);
        sb_free(&out);
        exocomp_machine_free(sm);
        free(bBuf); free(line); continue;
      }
      g_sessions[sid].active = true;
      g_sessions[sid].m = sm;
      g_sessions[sid].maxMem = (uint32_t)(rMem < 4096 ? 4096 : rMem);
      g_sessions[sid].turnsSinceCompact = 0;
      g_sessions[sid].stateVal = st;
      printf("{\"status\":\"completed\",\"sid\":%d}\n", sid);
      fflush(stdout);
      free(bBuf);
    } else if (strncmp(line, "SESS_FORK ", 10) == 0) {
      int sid = -1;
      if (sscanf(line, "SESS_FORK %d", &sid) != 1 || sid < 0 || sid >= EXO_MAX_SESSIONS || !g_sessions[sid].active) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      int nsid = sess_alloc_slot();
      if (nsid < 0) {
        fputs("{\"status\":\"faulted\",\"kind\":\"SessionLimit\",\"message\":\"Max concurrent sessions exceeded\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      ExoLiveSession *srcS = &g_sessions[sid];
      VerinRtHeader *srcHdr = (VerinRtHeader *)srcS->m;
      srcHdr->fuel_limit = 2147483647; srcHdr->fuel_remaining = 2147483647;
      VerinBytesView bv = exocomp_view_sessionSaveLiveJs_bytes(srcS->m, srcS->stateVal);
      VerinMachine *sm = exocomp_machine_new(2147483647, 1);
      exocomp_machine_start(sm);
      VerinRtHeader *shdr = (VerinRtHeader *)sm;
      shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
      VerinVal vBytes = verin_bytes_view_c(shdr, bv.ptr, bv.len);
      VerinVal st = exocomp_view_sessionRestoreLiveJs(sm, vBytes, (double)srcS->maxMem);
      if (exocomp_view_sessionStateOkJs(sm, st) == 0.0) {
        exocomp_machine_free(sm);
        fputs("{\"status\":\"faulted\",\"kind\":\"SnapshotError\",\"message\":\"Fork failed\"}\n", stdout);
        fflush(stdout); free(line); continue;
      }
      g_sessions[nsid].active = true;
      g_sessions[nsid].m = sm;
      g_sessions[nsid].maxMem = srcS->maxMem;
      g_sessions[nsid].turnsSinceCompact = 0;
      g_sessions[nsid].stateVal = st;
      printf("{\"status\":\"completed\",\"sid\":%d}\n", nsid);
      fflush(stdout);
    } else if (strncmp(line, "SESS_CLOSE ", 11) == 0) {
      int sid = -1;
      if (sscanf(line, "SESS_CLOSE %d", &sid) == 1) sess_close_slot(sid);
      fputs("{\"status\":\"completed\",\"closed\":true}\n", stdout);
      fflush(stdout);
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
    live_sessions_free_all();
    bc_cache_free_all();
    exocomp_machine_free(m);
    return 0;
  }
  if (stdioMode) {
    run_stdio_daemon(m, strictMath);
    live_sessions_free_all();
    bc_cache_free_all();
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

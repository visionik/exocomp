// Exocomp In-Process Plain-C11 Node N-API Addon (`exocomp.node`)
//
// Zero-IPC embedding of `dist/libexocomp.a` (caps: none, ambientSyscalls: 0) +
// `exocomp_jit.c` (Pure-Verin Native JIT W^X trampoline) directly inside Node.js.
// Eliminates stdio pipe & process-framing overhead (~13 us plugin-reducer, ~20 us SESS_CALL).

#define EXO_JIT_AS_LIBRARY 1
#include "../jit/exocomp_jit.c"
#include "exocomp.h"
#include <node_api.h>

static VerinMachine *g_main_m = NULL;

static VerinMachine *ensure_main_machine(void) {
  if (!g_main_m) {
    g_main_m = exocomp_machine_new(2147483647, 1);
    exocomp_machine_start(g_main_m);
  }
  return g_main_m;
}

static const char *napi_verin_str_ptr(VerinVal v, size_t *outLen) {
  if ((v & VERIN_TAG_MASK) != VERIN_TAG_STR) { *outLen = 0; return ""; }
  const VerinStr *s = (const VerinStr *)(uintptr_t)(v & VERIN_PTR_MASK);
  if (!s || !s->ptr) { *outLen = 0; return ""; }
  *outLen = s->len;
  return s->ptr;
}

static VerinVal napi_verin_bytes_view(VerinRtHeader *hdr, const uint8_t *data, size_t len) {
  VerinVal s = verin_str_lit(hdr, (const char *)(data ? data : (const uint8_t *)""), (uint32_t)len);
  return verin_tbuf_view_str(hdr, s);
}

static VerinVal napi_verin_str_copy(VerinRtHeader *hdr, const char *s, size_t len) {
  if (!s || len == 0) return verin_str_lit(hdr, "", 0);
  VerinVal b = verin_str_builder_new(hdr);
  b = verin_str_builder_push(hdr, b, verin_str_lit(hdr, s, (uint32_t)len));
  return verin_str_builder_str(hdr, b);
}

static char *napi_get_str(napi_env env, napi_value val, size_t *outLen) {
  size_t len = 0;
  napi_get_value_string_utf8(env, val, NULL, 0, &len);
  char *buf = (char *)malloc(len + 1);
  if (!buf) { *outLen = 0; return NULL; }
  size_t got = 0;
  napi_get_value_string_utf8(env, val, buf, len + 1, &got);
  buf[got] = '\0';
  *outLen = got;
  return buf;
}

// ---- 32-entry live pre-verified CompiledScript LRU cache ----
#define NAPI_BC_CACHE_SIZE 32
typedef struct NapiBcEntry {
  uint64_t hash;
  uint64_t lastUse;
  char *src;
  size_t srcLen;
  VerinMachine *cm;
  VerinVal csVal;
} NapiBcEntry;

static NapiBcEntry g_napi_bc[NAPI_BC_CACHE_SIZE];
static uint64_t g_napi_bc_clock = 0;

static uint64_t napi_fnv1a_64(const char *s, size_t n) {
  uint64_t h = 14695981039346656037ULL;
  for (size_t i = 0; i < n; ++i) { h ^= (uint8_t)s[i]; h *= 1099511628211ULL; }
  return h;
}

static void napi_bc_free_slot(int i) {
  free(g_napi_bc[i].src);
  if (g_napi_bc[i].cm) exocomp_machine_free(g_napi_bc[i].cm);
  g_napi_bc[i].src = NULL;
  g_napi_bc[i].cm = NULL;
  g_napi_bc[i].csVal = 0;
  g_napi_bc[i].srcLen = 0;
  g_napi_bc[i].lastUse = 0;
  g_napi_bc[i].hash = 0;
}

static const NapiBcEntry *napi_bc_lookup(const char *src, size_t len, uint64_t h) {
  for (int i = 0; i < NAPI_BC_CACHE_SIZE; ++i) {
    if (g_napi_bc[i].cm && g_napi_bc[i].hash == h && g_napi_bc[i].srcLen == len &&
        (len == 0 || memcmp(g_napi_bc[i].src, src, len) == 0)) {
      g_napi_bc[i].lastUse = ++g_napi_bc_clock;
      return &g_napi_bc[i];
    }
  }
  return NULL;
}

static const NapiBcEntry *napi_bc_compile(const char *src, size_t len, uint64_t h,
                                          char **errOut, size_t *errLenOut) {
  *errOut = NULL; *errLenOut = 0;
  VerinMachine *cm = exocomp_machine_new(2147483647, 1);
  if (!cm) return NULL;
  exocomp_machine_start(cm);
  VerinRtHeader *chdr = (VerinRtHeader *)cm;
  chdr->fuel_limit = 2147483647; chdr->fuel_remaining = 2147483647;
  VerinVal vSrc = verin_str_lit(chdr, src, (uint32_t)len);
  VerinVal cs = exocomp_view_compileLiveScriptJs(cm, vSrc);
  if (exocomp_view_compiledScriptOkJs(cm, cs) == 0.0) {
    VerinVal ev = exocomp_view_compiledScriptErrJs(cm, cs);
    size_t eLen = 0;
    const char *ePtr = napi_verin_str_ptr(ev, &eLen);
    char *cp = (char *)malloc(eLen + 1);
    if (cp) { if (eLen > 0) memcpy(cp, ePtr, eLen); cp[eLen] = '\0'; *errOut = cp; *errLenOut = eLen; }
    exocomp_machine_free(cm);
    return NULL;
  }
  int slot = 0;
  uint64_t oldest = UINT64_MAX;
  for (int i = 0; i < NAPI_BC_CACHE_SIZE; ++i) {
    if (!g_napi_bc[i].cm) { slot = i; break; }
    if (g_napi_bc[i].lastUse < oldest) { oldest = g_napi_bc[i].lastUse; slot = i; }
  }
  napi_bc_free_slot(slot);
  g_napi_bc[slot].src = (char *)malloc(len + 1);
  if (!g_napi_bc[slot].src) { exocomp_machine_free(cm); return NULL; }
  if (len > 0) memcpy(g_napi_bc[slot].src, src, len);
  g_napi_bc[slot].src[len] = '\0';
  g_napi_bc[slot].cm = cm;
  g_napi_bc[slot].csVal = cs;
  g_napi_bc[slot].hash = h;
  g_napi_bc[slot].srcLen = len;
  g_napi_bc[slot].lastUse = ++g_napi_bc_clock;
  return &g_napi_bc[slot];
}

// ---- 64-slot live resident session table ----
#define NAPI_MAX_SESSIONS 64
typedef struct NapiSession {
  bool active;
  VerinMachine *m;
  VerinVal stateVal;
  uint32_t maxMem;
  uint32_t turns;
} NapiSession;

static NapiSession g_napi_sess[NAPI_MAX_SESSIONS];

static int napi_sess_alloc(void) {
  for (int i = 0; i < NAPI_MAX_SESSIONS; ++i) if (!g_napi_sess[i].active) return i;
  return -1;
}

static void napi_sess_close_slot(int sid) {
  if (sid < 0 || sid >= NAPI_MAX_SESSIONS || !g_napi_sess[sid].active) return;
  if (g_napi_sess[sid].m) exocomp_machine_free(g_napi_sess[sid].m);
  g_napi_sess[sid].active = false;
  g_napi_sess[sid].m = NULL;
  g_napi_sess[sid].stateVal = 0;
  g_napi_sess[sid].turns = 0;
}

static void napi_sess_compact(int sid) {
  NapiSession *s = &g_napi_sess[sid];
  if (!s->active || !s->m) return;
  VerinRtHeader *shdr = (VerinRtHeader *)s->m;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinBytesView bv = exocomp_view_sessionSaveLiveJs_bytes(s->m, s->stateVal);
  if (bv.len < 80 || !bv.ptr) return;
  VerinMachine *nm = exocomp_machine_new(2147483647, 1);
  exocomp_machine_start(nm);
  VerinRtHeader *nhdr = (VerinRtHeader *)nm;
  nhdr->fuel_limit = 2147483647; nhdr->fuel_remaining = 2147483647;
  VerinVal vBytes = napi_verin_bytes_view(nhdr, bv.ptr, bv.len);
  VerinVal nst = exocomp_view_sessionRestoreLiveJs(nm, vBytes, (double)s->maxMem);
  if (exocomp_view_sessionStateOkJs(nm, nst) != 0.0) {
    exocomp_machine_free(s->m);
    s->m = nm;
    s->stateVal = nst;
    s->turns = 0;
  } else {
    exocomp_machine_free(nm);
  }
}

static void napi_cleanup_all(void *arg) {
  (void)arg;
  for (int i = 0; i < NAPI_BC_CACHE_SIZE; ++i) napi_bc_free_slot(i);
  for (int i = 0; i < NAPI_MAX_SESSIONS; ++i) napi_sess_close_slot(i);
  if (g_main_m) { exocomp_machine_free(g_main_m); g_main_m = NULL; }
}

static int napi_pick_exoj_arch(const char *mode) {
#if defined(EXO_ARCH_A64)
  (void)mode;
  return 3; // ARCH_ARM64
#else
  if (strcmp(mode, "jit-sse2") == 0) return 1;
  if (strcmp(mode, "jit-avx") == 0) return 2;
  if (strcmp(mode, "jit-avx2") == 0) return 4;
  __builtin_cpu_init();
  if (__builtin_cpu_supports("avx2") && __builtin_cpu_supports("fma")) return 4;
  return __builtin_cpu_supports("avx") ? 2 : 1;
#endif
}

// evalAuto(code, toolsJson, fuel, maxMem, mode) -> JSON string
static napi_value fn_eval_auto(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  size_t cLen = 0, tLen = 0, mLen = 0;
  char *code = argc >= 1 ? napi_get_str(env, argv[0], &cLen) : strdup("");
  char *tools = argc >= 2 ? napi_get_str(env, argv[1], &tLen) : strdup("");
  double fuel = 10000000.0, maxMem = 8388608.0;
  if (argc >= 3) napi_get_value_double(env, argv[2], &fuel);
  if (argc >= 4) napi_get_value_double(env, argv[3], &maxMem);
  char *mode = argc >= 5 ? napi_get_str(env, argv[4], &mLen) : strdup("auto");

  VerinMachine *m = ensure_main_machine();
  VerinRtHeader *hdr = (VerinRtHeader *)m;
  verin_rt_reset_step(hdr);
  hdr->fuel_limit = 2147483647; hdr->fuel_remaining = 2147483647;

  bool tryJit = tLen == 0 && (strcmp(mode, "auto") == 0 || strncmp(mode, "jit", 3) == 0);
  if (tryJit) {
    int archCode = napi_pick_exoj_arch(mode);
    VerinVal vSrc = verin_str_lit(hdr, code, (uint32_t)cLen);
    VerinBytesView bv = exocomp_view_compileExojBytes_bytes(m, vSrc, (double)archCode, 0.0);
    if (bv.len >= 24 && bv.ptr && bv.ptr[0] == 'E' && bv.ptr[1] == 'X' && bv.ptr[2] == 'O' && bv.ptr[3] == 'J') {
      ExoJitResult jr = exo_run_exoj(bv.ptr, bv.len, 1, 0, (int64_t)fuel, (uint32_t)maxMem, 512);
      verin_rt_reset_step(hdr);
      char outBuf[512];
      int n = 0;
      if (jr.ok) {
        if (isnan(jr.value)) {
          n = snprintf(outBuf, sizeof(outBuf), "{\"status\":\"completed\",\"backend\":\"pure-verin-jit\",\"value\":\"NaN\",\"fuelUsed\":%lld,\"runUs\":%.6f}", (long long)jr.fuelUsed, jr.runUs);
        } else if (isinf(jr.value)) {
          n = snprintf(outBuf, sizeof(outBuf), "{\"status\":\"completed\",\"backend\":\"pure-verin-jit\",\"value\":\"%sInfinity\",\"fuelUsed\":%lld,\"runUs\":%.6f}", jr.value < 0 ? "-" : "", (long long)jr.fuelUsed, jr.runUs);
        } else {
          n = snprintf(outBuf, sizeof(outBuf), "{\"status\":\"completed\",\"backend\":\"pure-verin-jit\",\"value\":%.15g,\"fuelUsed\":%lld,\"runUs\":%.6f}", jr.value, (long long)jr.fuelUsed, jr.runUs);
        }
      } else {
        const char *kind = jr.trapCode != 0 ? exo_trap_name(jr.trapCode) : "JitError";
        n = snprintf(outBuf, sizeof(outBuf), "{\"status\":\"faulted\",\"backend\":\"pure-verin-jit\",\"kind\":\"%s\",\"fuelUsed\":%lld}", kind, (long long)jr.fuelUsed);
      }
      napi_value ret;
      napi_create_string_utf8(env, outBuf, (size_t)n, &ret);
      free(code); free(tools); free(mode);
      return ret;
    }
    verin_rt_reset_step(hdr);
  }

  uint64_t h = napi_fnv1a_64(code, cLen);
  const NapiBcEntry *ce = napi_bc_lookup(code, cLen, h);
  if (!ce) {
    char *errStr = NULL; size_t errLen = 0;
    ce = napi_bc_compile(code, cLen, h, &errStr, &errLen);
    if (!ce && errStr) {
      napi_value ret;
      napi_create_string_utf8(env, errStr, errLen, &ret);
      free(errStr); free(code); free(tools); free(mode);
      verin_rt_reset_step(hdr);
      return ret;
    }
    free(errStr);
  }
  VerinVal vTools = verin_str_lit(hdr, tools, (uint32_t)tLen);
  VerinVal vRes = ce
    ? exocomp_view_evalLiveScriptJs(m, ce->csVal, vTools, fuel, maxMem)
    : exocomp_view_evalWithTools(m, verin_str_lit(hdr, code, (uint32_t)cLen), vTools, fuel, maxMem);
  size_t rLen = 0;
  const char *rPtr = napi_verin_str_ptr(vRes, &rLen);
  napi_value ret;
  napi_create_string_utf8(env, rPtr, rLen, &ret);
  verin_rt_reset_step(hdr);
  free(code); free(tools); free(mode);
  return ret;
}

// sessCreate(maxMem, metaJson) -> sid (int)
static napi_value fn_sess_create(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  double maxMem = 8388608.0;
  if (argc >= 1) napi_get_value_double(env, argv[0], &maxMem);
  size_t mLen = 0;
  char *meta = argc >= 2 ? napi_get_str(env, argv[1], &mLen) : strdup("null");
  int sid = napi_sess_alloc();
  if (sid < 0) {
    free(meta);
    napi_value ret; napi_create_int32(env, -1, &ret); return ret;
  }
  VerinMachine *sm = exocomp_machine_new(2147483647, 1);
  exocomp_machine_start(sm);
  VerinRtHeader *shdr = (VerinRtHeader *)sm;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinVal vMeta = (meta && mLen > 0) ? napi_verin_str_copy(shdr, meta, mLen) : verin_str_lit(shdr, "null", 4);
  g_napi_sess[sid].active = true;
  g_napi_sess[sid].m = sm;
  g_napi_sess[sid].maxMem = (uint32_t)(maxMem < 4096.0 ? 4096.0 : maxMem);
  g_napi_sess[sid].turns = 0;
  g_napi_sess[sid].stateVal = exocomp_view_sessionCreateLiveJs(sm, (double)g_napi_sess[sid].maxMem, vMeta);
  free(meta);
  napi_value ret; napi_create_int32(env, sid, &ret); return ret;
}

static napi_value finish_sess_turn(napi_env env, int sid, VerinVal turn) {
  NapiSession *s = &g_napi_sess[sid];
  double ok = exocomp_view_sessionTurnOkJs(s->m, turn);
  VerinVal jv = exocomp_view_sessionTurnJsonJs(s->m, turn);
  if (ok != 0.0) {
    s->stateVal = exocomp_view_sessionTurnStateJs(s->m, turn);
    s->turns++;
  }
  size_t rLen = 0;
  const char *rPtr = napi_verin_str_ptr(jv, &rLen);
  napi_value ret;
  napi_create_string_utf8(env, rPtr, rLen, &ret);
  if (ok != 0.0 && s->turns >= 256) napi_sess_compact(sid);
  return ret;
}

// sessEvalSlice(sid, code, toolsJson, fuel, sliceFuel, maxMem) -> JSON string
static napi_value fn_sess_eval_slice(napi_env env, napi_callback_info info) {
  size_t argc = 6; napi_value argv[6];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t sid = -1; double fuel = 1000000.0, sliceFuel = 0.0, maxMem = 8388608.0;
  napi_get_value_int32(env, argv[0], &sid);
  size_t cLen = 0, tLen = 0;
  char *code = napi_get_str(env, argv[1], &cLen);
  char *tools = argc >= 3 ? napi_get_str(env, argv[2], &tLen) : strdup("");
  if (argc >= 4) napi_get_value_double(env, argv[3], &fuel);
  if (argc >= 5) napi_get_value_double(env, argv[4], &sliceFuel);
  if (argc >= 6) napi_get_value_double(env, argv[5], &maxMem);
  if (sid < 0 || sid >= NAPI_MAX_SESSIONS || !g_napi_sess[sid].active) {
    free(code); free(tools);
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  NapiSession *s = &g_napi_sess[sid];
  VerinRtHeader *shdr = (VerinRtHeader *)s->m;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinVal turn = exocomp_view_sessionEvalLiveSliceJs(
      s->m, s->stateVal, verin_str_lit(shdr, code, (uint32_t)cLen),
      verin_str_lit(shdr, tools, (uint32_t)tLen), fuel, sliceFuel, maxMem);
  napi_value ret = finish_sess_turn(env, sid, turn);
  free(code); free(tools);
  return ret;
}

// sessCallSlice(sid, fnName, argsJson, toolsJson, fuel, sliceFuel, maxMem) -> JSON string
static napi_value fn_sess_call_slice(napi_env env, napi_callback_info info) {
  size_t argc = 7; napi_value argv[7];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t sid = -1; double fuel = 1000000.0, sliceFuel = 0.0, maxMem = 8388608.0;
  napi_get_value_int32(env, argv[0], &sid);
  size_t fLen = 0, aLen = 0, tLen = 0;
  char *fnName = napi_get_str(env, argv[1], &fLen);
  char *args = argc >= 3 ? napi_get_str(env, argv[2], &aLen) : strdup("[]");
  char *tools = argc >= 4 ? napi_get_str(env, argv[3], &tLen) : strdup("");
  if (argc >= 5) napi_get_value_double(env, argv[4], &fuel);
  if (argc >= 6) napi_get_value_double(env, argv[5], &sliceFuel);
  if (argc >= 7) napi_get_value_double(env, argv[6], &maxMem);
  if (sid < 0 || sid >= NAPI_MAX_SESSIONS || !g_napi_sess[sid].active) {
    free(fnName); free(args); free(tools);
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  NapiSession *s = &g_napi_sess[sid];
  VerinRtHeader *shdr = (VerinRtHeader *)s->m;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinVal turn = exocomp_view_sessionCallLiveSliceJs(
      s->m, s->stateVal, verin_str_lit(shdr, fnName, (uint32_t)fLen),
      verin_str_lit(shdr, args, (uint32_t)aLen), verin_str_lit(shdr, tools, (uint32_t)tLen),
      fuel, sliceFuel, maxMem);
  napi_value ret = finish_sess_turn(env, sid, turn);
  free(fnName); free(args); free(tools);
  return ret;
}

// sessResume(sid, toolsJson, fuel, sliceFuel, maxMem) -> JSON string
static napi_value fn_sess_resume(napi_env env, napi_callback_info info) {
  size_t argc = 5; napi_value argv[5];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t sid = -1; double fuel = 0.0, sliceFuel = 0.0, maxMem = 8388608.0;
  napi_get_value_int32(env, argv[0], &sid);
  size_t tLen = 0;
  char *tools = argc >= 2 ? napi_get_str(env, argv[1], &tLen) : strdup("");
  if (argc >= 3) napi_get_value_double(env, argv[2], &fuel);
  if (argc >= 4) napi_get_value_double(env, argv[3], &sliceFuel);
  if (argc >= 5) napi_get_value_double(env, argv[4], &maxMem);
  if (sid < 0 || sid >= NAPI_MAX_SESSIONS || !g_napi_sess[sid].active) {
    free(tools);
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  NapiSession *s = &g_napi_sess[sid];
  VerinRtHeader *shdr = (VerinRtHeader *)s->m;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinVal turn = exocomp_view_sessionResumeLiveJs(
      s->m, s->stateVal, verin_str_lit(shdr, tools, (uint32_t)tLen), fuel, sliceFuel, maxMem);
  napi_value ret = finish_sess_turn(env, sid, turn);
  free(tools);
  return ret;
}

// sessSave(sid) -> Uint8Array
static napi_value fn_sess_save(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t sid = -1; napi_get_value_int32(env, argv[0], &sid);
  if (sid < 0 || sid >= NAPI_MAX_SESSIONS || !g_napi_sess[sid].active) {
    napi_value ab, ta; napi_create_arraybuffer(env, 0, NULL, &ab);
    napi_create_typedarray(env, napi_uint8_array, 0, ab, 0, &ta);
    return ta;
  }
  NapiSession *s = &g_napi_sess[sid];
  VerinRtHeader *shdr = (VerinRtHeader *)s->m;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinBytesView bv = exocomp_view_sessionSaveLiveJs_bytes(s->m, s->stateVal);
  void *dst = NULL; napi_value ab, ta;
  napi_create_arraybuffer(env, bv.len, &dst, &ab);
  if (bv.len > 0 && bv.ptr && dst) memcpy(dst, bv.ptr, bv.len);
  napi_create_typedarray(env, napi_uint8_array, bv.len, ab, 0, &ta);
  return ta;
}

// sessRestore(uint8Array, maxMem) -> JSON string (`{"status":"completed","sid":N}` or rejected)
static napi_value fn_sess_restore(napi_env env, napi_callback_info info) {
  size_t argc = 2; napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  napi_typedarray_type ttype; size_t bLen = 0; void *bPtr = NULL;
  napi_get_typedarray_info(env, argv[0], &ttype, &bLen, &bPtr, NULL, NULL);
  double maxMem = 8388608.0;
  if (argc >= 2) napi_get_value_double(env, argv[1], &maxMem);
  int sid = napi_sess_alloc();
  if (sid < 0) {
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SessionLimit\",\"message\":\"Max concurrent sessions exceeded\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  VerinMachine *sm = exocomp_machine_new(2147483647, 1);
  exocomp_machine_start(sm);
  VerinRtHeader *shdr = (VerinRtHeader *)sm;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinVal vBytes = napi_verin_bytes_view(shdr, (const uint8_t *)bPtr, bLen);
  VerinVal st = exocomp_view_sessionRestoreLiveJs(sm, vBytes, maxMem);
  if (exocomp_view_sessionStateOkJs(sm, st) == 0.0) {
    VerinVal ev = exocomp_view_sessionStateErrJs(sm, st);
    size_t eLen = 0; const char *ePtr = napi_verin_str_ptr(ev, &eLen);
    char buf[512];
    int n = snprintf(buf, sizeof(buf), "{\"status\":\"rejected\",\"kind\":\"SnapshotError\",\"message\":\"%.*s\"}", (int)(eLen < 380 ? eLen : 380), ePtr);
    exocomp_machine_free(sm);
    napi_value ret; napi_create_string_utf8(env, buf, (size_t)n, &ret); return ret;
  }
  g_napi_sess[sid].active = true;
  g_napi_sess[sid].m = sm;
  g_napi_sess[sid].maxMem = (uint32_t)(maxMem < 4096.0 ? 4096.0 : maxMem);
  g_napi_sess[sid].turns = 0;
  g_napi_sess[sid].stateVal = st;
  char buf[64];
  int n = snprintf(buf, sizeof(buf), "{\"status\":\"completed\",\"sid\":%d}", sid);
  napi_value ret; napi_create_string_utf8(env, buf, (size_t)n, &ret); return ret;
}

// sessFork(sid) -> JSON string
static napi_value fn_sess_fork(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t sid = -1; napi_get_value_int32(env, argv[0], &sid);
  if (sid < 0 || sid >= NAPI_MAX_SESSIONS || !g_napi_sess[sid].active) {
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SessionError\",\"message\":\"Invalid session id\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  int nsid = napi_sess_alloc();
  if (nsid < 0) {
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SessionLimit\",\"message\":\"Max concurrent sessions exceeded\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  NapiSession *src = &g_napi_sess[sid];
  VerinRtHeader *srcHdr = (VerinRtHeader *)src->m;
  srcHdr->fuel_limit = 2147483647; srcHdr->fuel_remaining = 2147483647;
  VerinBytesView bv = exocomp_view_sessionSaveLiveJs_bytes(src->m, src->stateVal);
  VerinMachine *sm = exocomp_machine_new(2147483647, 1);
  exocomp_machine_start(sm);
  VerinRtHeader *shdr = (VerinRtHeader *)sm;
  shdr->fuel_limit = 2147483647; shdr->fuel_remaining = 2147483647;
  VerinVal st = exocomp_view_sessionRestoreLiveJs(sm, napi_verin_bytes_view(shdr, bv.ptr, bv.len), (double)src->maxMem);
  if (exocomp_view_sessionStateOkJs(sm, st) == 0.0) {
    exocomp_machine_free(sm);
    napi_value ret; napi_create_string_utf8(env, "{\"status\":\"faulted\",\"kind\":\"SnapshotError\",\"message\":\"Fork failed\"}", NAPI_AUTO_LENGTH, &ret);
    return ret;
  }
  g_napi_sess[nsid].active = true;
  g_napi_sess[nsid].m = sm;
  g_napi_sess[nsid].maxMem = src->maxMem;
  g_napi_sess[nsid].turns = 0;
  g_napi_sess[nsid].stateVal = st;
  char buf[64];
  int n = snprintf(buf, sizeof(buf), "{\"status\":\"completed\",\"sid\":%d}", nsid);
  napi_value ret; napi_create_string_utf8(env, buf, (size_t)n, &ret); return ret;
}

// sessVerify(uint8Array) -> JSON string
static napi_value fn_sess_verify(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  napi_typedarray_type ttype; size_t bLen = 0; void *bPtr = NULL;
  napi_get_typedarray_info(env, argv[0], &ttype, &bLen, &bPtr, NULL, NULL);
  VerinMachine *m = ensure_main_machine();
  VerinRtHeader *hdr = (VerinRtHeader *)m;
  verin_rt_reset_step(hdr);
  hdr->fuel_limit = 2147483647; hdr->fuel_remaining = 2147483647;
  VerinVal vRes = exocomp_view_sessionVerifyJs(m, napi_verin_bytes_view(hdr, (const uint8_t *)bPtr, bLen));
  size_t rLen = 0; const char *rPtr = napi_verin_str_ptr(vRes, &rLen);
  napi_value ret; napi_create_string_utf8(env, rPtr, rLen, &ret);
  verin_rt_reset_step(hdr);
  return ret;
}

// sessClose(sid) -> boolean
static napi_value fn_sess_close(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t sid = -1; napi_get_value_int32(env, argv[0], &sid);
  napi_sess_close_slot(sid);
  napi_value ret; napi_get_boolean(env, true, &ret); return ret;
}

static napi_value init_module(napi_env env, napi_value exports) {
  napi_add_env_cleanup_hook(env, napi_cleanup_all, NULL);
  napi_property_descriptor props[] = {
    { "evalAuto",      NULL, fn_eval_auto,       NULL, NULL, NULL, napi_default, NULL },
    { "sessCreate",    NULL, fn_sess_create,     NULL, NULL, NULL, napi_default, NULL },
    { "sessEvalSlice", NULL, fn_sess_eval_slice, NULL, NULL, NULL, napi_default, NULL },
    { "sessCallSlice", NULL, fn_sess_call_slice, NULL, NULL, NULL, napi_default, NULL },
    { "sessResume",    NULL, fn_sess_resume,     NULL, NULL, NULL, napi_default, NULL },
    { "sessSave",      NULL, fn_sess_save,       NULL, NULL, NULL, napi_default, NULL },
    { "sessRestore",   NULL, fn_sess_restore,    NULL, NULL, NULL, napi_default, NULL },
    { "sessFork",      NULL, fn_sess_fork,       NULL, NULL, NULL, napi_default, NULL },
    { "sessVerify",    NULL, fn_sess_verify,     NULL, NULL, NULL, napi_default, NULL },
    { "sessClose",     NULL, fn_sess_close,      NULL, NULL, NULL, napi_default, NULL },
  };
  napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init_module)

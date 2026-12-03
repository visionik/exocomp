/*
 * Exocomp C11 Embedding Example (SPEC Section 13.1)
 *
 * Build & run after `npm run build:dist`:
 *   clang -O2 -I dist examples/embed.c dist/libexocomp.a -lm -o embed && ./embed
 *
 * Zero ambient OS syscalls (`caps: none`): Exocomp evaluates strict TypeScript
 * entirely inside a bounded deterministic arena and returns JSON envelopes.
 */
#include "exocomp.h"
#include <stdio.h>
#include <string.h>

static void print_verin_str(VerinVal v) {
  VerinStr* s = (VerinStr*)(uintptr_t)(v & VERIN_PTR_MASK);
  fwrite(s->ptr, 1, s->len, stdout);
  fputc('\n', stdout);
}

int main(void) {
  VerinMachine* m = exocomp_machine_new(50000000, 1);
  exocomp_machine_start(m);
  VerinRtHeader* h = (VerinRtHeader*)m;

  /* 1. Evaluate native TypeScript directly with deterministic fuel & memory caps */
  const char* ts_code =
    "const xs: number[] = [1, 2, 3, 4, 5]; "
    "return xs.map((x: number): number => x * x).reduce((a: number, b: number): number => a + b, 0);";
  VerinVal res_eval = exocomp_view_evalJs(
    m, verin_str_lit(h, ts_code, (uint32_t)strlen(ts_code)), 100000.0, 4194304.0);
  print_verin_str(res_eval);

  /* 2. Compile-time security gate: eval() is rejected before bytecode execution */
  const char* bad_code = "return eval('1 + 1');";
  VerinVal res_bad = exocomp_view_checkJs(
    m, verin_str_lit(h, bad_code, (uint32_t)strlen(bad_code)));
  print_verin_str(res_bad);

  /* 3. Phase 5 TypeScript-guided WASM AOT compilation directly from C11 */
  const char* aot_code = "function sq(x: number): number { return x * x; }";
  const char* target = "wasm";
  VerinVal res_aot = exocomp_view_aotCompileJs(
    m,
    verin_str_lit(h, aot_code, (uint32_t)strlen(aot_code)),
    verin_str_lit(h, target, (uint32_t)strlen(target)));
  print_verin_str(res_aot);

  exocomp_machine_free(m);
  return 0;
}

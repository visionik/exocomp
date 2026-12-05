#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../.." && pwd)"
CC="${CC:-cc}"

NODE_INC=""
for p in /usr/include/node /usr/local/include/node "$(dirname "$(which node)")/../include/node"; do
  if [[ -f "$p/node_api.h" ]]; then NODE_INC="$p"; break; fi
done
if [[ -z "$NODE_INC" ]]; then
  echo "[exocomp-napi] node_api.h not found; skipping N-API addon build"
  exit 1
fi

echo "[exocomp-napi] Building in-process C11 Node N-API addon ($CC -std=c11 -O3 -fPIC -shared)..."
if [[ "$(uname -s)" == "Darwin" ]]; then
  "$CC" -std=c11 -O3 -fPIC -shared -undefined dynamic_lookup -Wall -Wextra \
    -I"$NODE_INC" -I"$ROOT/dist" \
    -o "$DIR/exocomp.node" "$DIR/exocomp_napi.c" "$ROOT/dist/libexocomp.a" -lm
else
  "$CC" -std=c11 -O3 -fPIC -shared -Wall -Wextra \
    -I"$NODE_INC" -I"$ROOT/dist" \
    -o "$DIR/exocomp.node" "$DIR/exocomp_napi.c" "$ROOT/dist/libexocomp.a" -lm
fi
ls -lh "$DIR/exocomp.node"

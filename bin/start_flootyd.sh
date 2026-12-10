#!/usr/bin/env bash
set -euo pipefail
cd "$HOME/.julia/dev/FlootyDaemon"
JULIA_BIN="${JULIA_BIN:-$(command -v julia || true)}"
if [ -z "$JULIA_BIN" ]; then
  JULIA_BIN="$HOME/.julia/juliaup/julia-nightly/bin/julia"
fi
exec "$JULIA_BIN" \
  --threads=4 --startup-file=no \
  --project="$HOME/.julia/dev/FlootyDaemon" \
  -m FlootyDaemon serve --serve-models

#!/usr/bin/env bash
set -euo pipefail
cd /home/arhik/.julia/dev/FlootyDaemon
exec /home/arhik/.julia/juliaup/julia-nightly/bin/julia \
  --threads=4 --startup-file=no \
  --project=/home/arhik/.julia/dev/FlootyDaemon \
  -m FlootyDaemon serve --serve-models

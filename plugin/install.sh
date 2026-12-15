#!/usr/bin/env bash
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
exec "${AGY_DSH_NODE:-node}" "$dir/install.mjs" "$@"

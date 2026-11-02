#!/usr/bin/env bash
# 包装 scripts/sync-kernel.mjs（DESIGN-v2.md §4.3）；用法同：bash scripts/sync-kernel.sh [--check|--list]
set -euo pipefail
exec node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sync-kernel.mjs" "$@"

#!/usr/bin/env bash
set -euo pipefail

pkill -f "wrangler dev" 2>/dev/null || true
echo "Stopped local Wrangler dev server if running."

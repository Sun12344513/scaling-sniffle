#!/usr/bin/env bash
set -euo pipefail

echo "Building MoonPro for Cloudflare Workers..."
npx vite build
npx wrangler d1 migrations apply moonpro-db --local

echo "Starting MoonPro Worker on port ${PORT:-3000}..."
exec npx wrangler dev --port "${PORT:-3000}" --ip 0.0.0.0 --local --persist-to .wrangler/state --show-interactive-dev-session=false

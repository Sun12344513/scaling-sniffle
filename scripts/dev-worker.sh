#!/usr/bin/env bash
set -euo pipefail

echo "Building MoonPro frontend bundle for Cloudflare Workers Assets..."
npx vite build

echo "Applying local Cloudflare D1 migrations..."
npx wrangler d1 migrations apply moonpro-db --local

echo "Starting MoonPro Cloudflare Worker on http://0.0.0.0:${PORT:-3000}..."
exec npx wrangler dev --port "${PORT:-3000}" --ip 0.0.0.0 --local --persist-to .wrangler/state --show-interactive-dev-session=false

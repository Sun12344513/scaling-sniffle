# MoonPro — Complete Cloudflare Workers AI Platform

**Power by Moon Studio**

MoonPro is an independent, self-hosted multimodal AI platform developed and owned by Moon Studio, running natively on **Cloudflare Workers** with **Cloudflare D1** relational and chunked binary object persistence, and **Workers Static Assets**.

---

## 1. Architecture

- **Frontend**: React 19 + TypeScript + Tailwind CSS v4 (Vite), safe Markdown (`marked` + `DOMPurify` + `highlight.js` + `KaTeX`), served via Cloudflare Workers Static Assets (`dist/`).
- **Backend**: Cloudflare Workers HTTP & Scheduled Cron entrypoint (`server.ts`, **Hono** router + `backend/`).
- **Database & Object Storage**: **Cloudflare D1** (`DB` binding) with SQL migrations in `migrations/`, storing relational tables plus chunked binary uploads, generated documents/files/ZIP bundles, and verified JSON database backups (`d1_objects` & `d1_object_chunks`).
- **Inference**: Optional Cloudflare Workers AI (`env.AI` when `ENABLE_WORKERS_AI="true"`) or configured external `llama.cpp` / `Ollama` HTTP endpoints (`services/text-engine/`).

---

## 2. Requirements

- Node.js `>= 22.0.0`, `npm >= 10`
- Cloudflare account + Wrangler CLI (`npx wrangler`) for remote deployment

---

## 3. Local Development

```bash
npm install
npm run dev
```

`npm run dev` builds the frontend (`dist/`), applies local D1 migrations (`migrations/*.sql`), and starts `wrangler dev` on `http://localhost:3000` with persistent local D1 state under `.wrangler/state`.

On first visit, MoonPro prompts you to create the initial **Moon Studio Administrator** account.

---

## 4. Configuration (`wrangler.jsonc` & `.dev.vars`)

- Copy `.dev.vars.example` to `.dev.vars` for local secrets/environment variables.
- Bindings configured in `wrangler.jsonc`:
  - `DB` (D1 database `moonpro-db`)
  - `ASSETS` (Static SPA directory `./dist`)
  - `triggers.crons` (`0 */6 * * *` scheduled temporary D1 object cleanup & database backup)

Environment variables:
- `APP_URL` (public base URL)
- `ENABLE_WORKERS_AI` (`"false"` by default; set `"true"` with an `[ai]` binding to enable Workers AI inference)
- `MOONPRO_LLAMACPP_URL` (optional HTTP/HTTPS llama.cpp server URL)
- `MOONPRO_OLLAMA_URL` (optional HTTP/HTTPS Ollama server URL)

---

## 5. Database Migrations & Deployment

```bash
# Apply migrations locally
npm run migrate

# Verify TypeScript + Worker bundle
npm run lint
npm run build

# Provision D1 on Cloudflare (first time)
npx wrangler d1 create moonpro-db
# Update database_id in wrangler.jsonc, then deploy:
npm run deploy
```

---

## 6. Testing & Verification

```bash
npm test
./scripts/healthcheck.sh
```

---

## 7. Developer API Documentation

Authenticate using `Authorization: Bearer mp_live_<your_key>` (generate keys in **Settings & API**):
- `GET /api/v1/health`
- `GET /api/v1/capabilities`
- `GET /api/v1/models`
- `GET /api/v1/tools`
- `POST /api/v1/chat` (`{ message, modelId?, stream? }`)
- `GET / POST /api/v1/conversations`
- `GET / DELETE /api/v1/conversations/:id`
- `POST /api/v1/files/upload`
- `GET /api/v1/files/:id`
- `GET / POST /api/v1/projects`
- `POST /api/v1/images/generate`
- `POST /api/v1/videos/generate`
- `POST /api/v1/audio/transcribe`
- `POST /api/v1/audio/synthesize`
- `GET /api/v1/jobs/:id`

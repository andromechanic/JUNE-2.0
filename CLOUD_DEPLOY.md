# JUNE 2.0 — Cloud Deployment Guide (`cloud-hosting` Branch)

This branch turns JUNE 2.0 into a **Vercel-hosted Company Voice Robot** powered exclusively by **DeepSeek** on the backend, **in-browser Kokoro-JS (WebGPU/WASM)** + **Web Speech / optional Groq Whisper** in desktop Chrome/Edge, and **real-time Studio tuning**.

---

## 1. Architecture Summary

- **Robot Screen (`/`, `/faces/board/`, `neural`, `radial`, `rain`)**:
  - Runs on desktop Chrome/Edge with built-in browser voice (`voice-client.js` + `tts-worker.js`).
  - **TTS**: `kokoro-js` WebGPU/WASM runs inside a Web Worker (cached ~85 MB once in browser IndexedDB, `$0` server cost), with instant `speechSynthesis` fallback while warming.
  - **STT**: Browser Web Speech API (`$0`, real-time) or optional **Groq Whisper Turbo** via `/api/stt`.
  - **60fps Visuals**: Web Audio `AnalyserNode` drives `core.js` directly at 60fps.
  - **Live Studio Sync**: Checks `/api/runtime-config` (`configVersion`) and applies new persona/voice/face/speed/mic-mode without a browser refresh.
- **Operator Studio (`/studio` or `/dashboard`)**:
  - PIN-protected console (`STUDIO_PIN`) for real-time editing of `AGENTS.md`, `MEMORY.md`, `notes/*.md`, robot voice/face settings, and DeepSeek parameters.
- **Backend (`/api/*`)**:
  - Zero-dependency Vercel Node.js functions: `/api/chat` (SSE streaming + prefix caching + optional `web_search` / `save_memory_note`), `/api/memory`, `/api/settings`, `/api/runtime-config`, `/api/auth`, `/api/stt`, `/api/test-connection`.

---

## 2. Vercel Environment Variables

In your Vercel Project → **Settings → Environment Variables**, set:

| Variable | Required | Purpose |
|---|---|---|
| `DEEPSEEK_API_KEY` | **Yes** | Your DeepSeek API key (`https://api.deepseek.com/v1`). Stays server-side only. |
| `STUDIO_PIN` | **Yes** | PIN/passphrase to lock `/studio` and all write APIs. |
| `AUTH_SECRET` | Recommended | Random 32+ char string for HMAC session cookies. |
| `UPSTASH_REDIS_REST_URL` | Recommended | Upstash Redis (or Vercel KV `KV_REST_API_URL`) so Studio edits to `AGENTS.md`, `memory/`, and settings persist across cold starts/deploys. Free tier works great. |
| `UPSTASH_REDIS_REST_TOKEN` | Recommended | Matching Upstash Redis (or `KV_REST_API_TOKEN`) token. |
| `KIOSK_PIN` | Optional | Set only if you also want visitors to enter a PIN before using `/faces/*`. Leave unset for open walk-up company kiosk screens. |
| `GROQ_API_KEY` | Optional | Enables Groq `whisper-large-v3-turbo` STT via `/api/stt` when selected in Studio. |

---

## 3. Deploy to Vercel

1. Import `andromechanic/JUNE-2.0` in Vercel and select branch **`cloud-hosting`** (or deploy via CLI: `vercel --prod`).
2. Vercel reads `vercel.json` automatically (`outputDirectory: "ai-visualizer"`, `api/**/*.mjs` functions, `/studio` rewrite, COOP/COEP headers).
3. Add the Environment Variables above and redeploy once.
4. Open `https://<your-app>.vercel.app/studio`, enter `STUDIO_PIN`, click **Test DeepSeek Ping**, and tune your company robot live!

---

## 4. Local Cloud Simulation (Before Deploying)

```bash
# Optional: set $env:DEEPSEEK_API_KEY="sk-..." and $env:STUDIO_PIN="1234"
npm run dev
# Opens http://127.0.0.1:3000/ and http://127.0.0.1:3000/studio

# Run automated smoke tests:
npm test
```

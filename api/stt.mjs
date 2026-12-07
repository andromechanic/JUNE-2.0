/*
 * /api/stt — Optional Groq Whisper free-tier transcription proxy
 * Accepts raw audio bytes (audio/webm, audio/wav, audio/ogg) and returns { ok, text }.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { requireKiosk } from "./_lib/auth.mjs";
import { methodNotAllowed, readRawBody, sendJson } from "./_lib/http.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return methodNotAllowed(res, ["POST"]);
  }
  if (!requireKiosk(req, res)) return;

  const groqKey = String(process.env.GROQ_API_KEY || "").trim();
  if (!groqKey) {
    return sendJson(
      res,
      { ok: false, error: "GROQ_API_KEY is not configured; switch STT to Web Speech API in Studio." },
      400
    );
  }

  try {
    const audioBuf = await readRawBody(req, 8 * 1024 * 1024);
    if (!audioBuf.length) {
      return sendJson(res, { ok: true, text: "" });
    }

    const ctype = String(req.headers["content-type"] || "audio/webm").split(";")[0].trim();
    const ext = ctype.includes("wav") ? "wav" : ctype.includes("ogg") ? "ogg" : "webm";

    const form = new FormData();
    form.append("file", new Blob([audioBuf], { type: ctype }), `speech.${ext}`);
    form.append("model", "whisper-large-v3-turbo");
    form.append("language", "en");
    form.append("response_format", "json");

    const resp = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${groqKey}` },
      body: form,
      signal: AbortSignal.timeout(15000),
    });

    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      return sendJson(res, { ok: false, error: `Groq HTTP ${resp.status}: ${err.slice(0, 120)}` }, 502);
    }

    const data = await resp.json();
    return sendJson(res, { ok: true, text: String(data.text || "").trim() });
  } catch (e) {
    return sendJson(res, { ok: false, error: e.message }, 500);
  }
}

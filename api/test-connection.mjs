/*
 * /api/test-connection — Studio-authed DeepSeek connectivity & latency ping
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { requireStudio } from "./_lib/auth.mjs";
import { methodNotAllowed, readJsonBody, sendJson } from "./_lib/http.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return methodNotAllowed(res, ["POST"]);
  }
  if (!requireStudio(req, res)) return;

  try {
    const body = await readJsonBody(req);
    const baseUrl = String(
      body.baseUrl || process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1"
    ).replace(/\/+$/, "");
    const model = String(body.model || "deepseek-chat").trim();
    const apiKey = String(process.env.DEEPSEEK_API_KEY || "").trim();

    if (!apiKey) {
      return sendJson(res, {
        ok: false,
        error: "DEEPSEEK_API_KEY env var is not set on server",
      });
    }

    const t0 = Date.now();
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
      }),
      signal: AbortSignal.timeout(8000),
    });

    const latencyMs = Date.now() - t0;
    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      return sendJson(res, {
        ok: false,
        latencyMs,
        error: `HTTP ${resp.status}: ${err.slice(0, 120)}`,
      });
    }

    return sendJson(res, { ok: true, status: resp.status, latencyMs, model });
  } catch (e) {
    return sendJson(res, { ok: false, error: e.message });
  }
}

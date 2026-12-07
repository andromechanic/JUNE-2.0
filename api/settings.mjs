/*
 * /api/settings — Studio-authed robot & DeepSeek configuration
 * Never reads or returns raw API keys to the client.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { getKioskPin, getStudioPin, requireStudio } from "./_lib/auth.mjs";
import { methodNotAllowed, readJsonBody, sendJson } from "./_lib/http.mjs";
import { getAllState, getStoreMode, updateSettings } from "./_lib/store.mjs";

function buildEnvStatus() {
  return {
    deepseekConfigured: Boolean(String(process.env.DEEPSEEK_API_KEY || "").trim()),
    groqConfigured: Boolean(String(process.env.GROQ_API_KEY || "").trim()),
    studioPinConfigured: Boolean(getStudioPin()),
    kioskPinConfigured: Boolean(getKioskPin()),
    storeMode: getStoreMode(),
    baseUrl: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1",
  };
}

export default async function handler(req, res) {
  if (!requireStudio(req, res)) return;

  if (req.method === "GET") {
    try {
      const state = await getAllState();
      return sendJson(res, {
        ok: true,
        configVersion: state.version,
        settings: state.settings,
        envStatus: buildEnvStatus(),
      });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 500);
    }
  }

  if (req.method === "POST") {
    try {
      const patch = await readJsonBody(req);
      const updated = await updateSettings(patch);
      return sendJson(res, {
        ok: true,
        configVersion: updated.version,
        settings: updated.settings,
        envStatus: buildEnvStatus(),
      });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 400);
    }
  }

  return methodNotAllowed(res, ["GET", "POST"]);
}

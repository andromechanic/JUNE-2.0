/*
 * /api/runtime-config — Safe public robot runtime config (never exposes secrets)
 * Polled lightly by active robot faces for real-time Studio hot-sync.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { requireKiosk } from "./_lib/auth.mjs";
import { methodNotAllowed, sendJson } from "./_lib/http.mjs";
import { buildPublicRuntimeConfig, getAllState } from "./_lib/store.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return methodNotAllowed(res, ["GET"]);
  }
  if (!requireKiosk(req, res)) return;

  try {
    const state = await getAllState();
    return sendJson(res, buildPublicRuntimeConfig(state));
  } catch (e) {
    return sendJson(res, { ok: false, error: e.message }, 500);
  }
}

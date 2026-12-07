/*
 * /api/auth — PIN verification & session cookies for Studio & Kiosk
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import {
  checkPin,
  clearSessionCookies,
  getKioskPin,
  getStudioPin,
  isKioskAuthed,
  isStudioAuthed,
  setSessionCookie,
} from "./_lib/auth.mjs";
import { methodNotAllowed, readJsonBody, sendJson } from "./_lib/http.mjs";

export default async function handler(req, res) {
  if (req.method === "GET") {
    return sendJson(res, {
      ok: true,
      studioAuthRequired: Boolean(getStudioPin()),
      studioAuthed: isStudioAuthed(req),
      kioskAuthRequired: Boolean(getKioskPin()),
      kioskAuthed: isKioskAuthed(req),
    });
  }

  if (req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const scope = body.scope === "kiosk" ? "kiosk" : "studio";
      if (!checkPin(scope, body.pin)) {
        return sendJson(res, { ok: false, error: "Invalid PIN" }, 401);
      }
      setSessionCookie(res, scope);
      return sendJson(res, {
        ok: true,
        scope,
        studioAuthed: scope === "studio" ? true : isStudioAuthed(req),
        kioskAuthed: true,
      });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 400);
    }
  }

  if (req.method === "DELETE") {
    clearSessionCookies(res);
    return sendJson(res, { ok: true });
  }

  return methodNotAllowed(res, ["GET", "POST", "DELETE"]);
}

/*
 * /api/memory — Studio-authed Identity (AGENTS.md) & Knowledge Vault CRUD
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { requireStudio } from "./_lib/auth.mjs";
import { methodNotAllowed, readJsonBody, sendJson } from "./_lib/http.mjs";
import {
  deleteVaultFile,
  getAllState,
  listVaultFiles,
  saveVaultFile,
} from "./_lib/store.mjs";

export default async function handler(req, res) {
  if (!requireStudio(req, res)) return;

  if (req.method === "GET") {
    try {
      const state = await getAllState();
      return sendJson(res, {
        ok: true,
        configVersion: state.version,
        files: listVaultFiles(state.files),
        active_file: "AGENTS.md",
      });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 500);
    }
  }

  if (req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = await saveVaultFile(body.file, body.content);
      return sendJson(res, {
        ok: true,
        file: saved.file,
        configVersion: saved.version,
      });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 400);
    }
  }

  if (req.method === "DELETE") {
    try {
      const body = await readJsonBody(req);
      const removed = await deleteVaultFile(body.file);
      return sendJson(res, {
        ok: true,
        file: removed.file,
        configVersion: removed.version,
      });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 400);
    }
  }

  return methodNotAllowed(res, ["GET", "POST", "DELETE"]);
}

/*
 * Local dev server mimicking Vercel static output (ai-visualizer/) + /api/*.mjs functions
 * Usage: node dev-server.mjs
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const STATIC_DIR = path.join(ROOT, "ai-visualizer");
const API_DIR = path.join(ROOT, "api");
const PORT = Number(process.env.PORT || 3000);

// Load .env.local or .env if present
for (const envFile of [".env.local", ".env"]) {
  const full = path.join(ROOT, envFile);
  if (!fs.existsSync(full)) continue;
  for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!(k in process.env)) process.env[k] = v;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".wav": "audio/wav",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
};

function setIsolationHeaders(res) {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath.startsWith("/api/")) {
    const fnName = urlPath.slice("/api/".length).replace(/[^a-zA-Z0-9_-]/g, "");
    const fnPath = path.join(API_DIR, `${fnName}.mjs`);
    if (!fnName || !fs.existsSync(fnPath)) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "API route not found" }));
      return;
    }
    try {
      const mod = await import(pathToFileURL(fnPath).href + `?t=${fs.statSync(fnPath).mtimeMs}`);
      await mod.default(req, res);
    } catch (e) {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: e.message }));
      }
    }
    return;
  }

  let rel = urlPath;
  if (rel === "/") rel = "/index.html";
  if (rel === "/studio" || rel === "/dashboard") rel = "/dashboard.html";

  let target = path.resolve(STATIC_DIR, rel.replace(/^\/+/, ""));
  if (target !== STATIC_DIR && !target.startsWith(STATIC_DIR + path.sep)) {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, "index.html");
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.statusCode = 404;
    res.end("Not found");
    return;
  }

  const ext = path.extname(target).toLowerCase();
  if ([".js", ".mjs", ".html", ".css"].includes(ext)) {
    setIsolationHeaders(res);
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  fs.createReadStream(target).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[june-cloud] dev server listening at http://127.0.0.1:${PORT}/`);
  console.log(`[june-cloud] Studio: http://127.0.0.1:${PORT}/studio`);
});

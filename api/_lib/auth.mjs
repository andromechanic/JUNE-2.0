/*
 * JUNE 2.0 — Auth utilities for Vercel serverless functions
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import crypto from "node:crypto";

const STUDIO_COOKIE = "june_studio";
const KIOSK_COOKIE = "june_kiosk";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

function getSecret() {
  return (
    process.env.AUTH_SECRET ||
    process.env.STUDIO_PIN ||
    process.env.DEEPSEEK_API_KEY ||
    "june-local-dev-secret-change-me"
  );
}

export function getStudioPin() {
  return String(process.env.STUDIO_PIN || process.env.ACCESS_PIN || "").trim();
}

export function getKioskPin() {
  return String(process.env.KIOSK_PIN || "").trim();
}

function sign(payloadStr) {
  return crypto
    .createHmac("sha256", getSecret())
    .update(payloadStr)
    .digest("base64url");
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createSessionToken(scope) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ scope, exp })).toString("base64url");
  const sig = sign(payload);
  return `${payload}.${sig}`;
}

export function verifySessionToken(token, expectedScope) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!safeEqual(sig, sign(payload))) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return data.scope === expectedScope && Number(data.exp) > Date.now();
  } catch {
    return false;
  }
}

export function parseCookies(req) {
  const header = req.headers?.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function isStudioAuthed(req) {
  const pin = getStudioPin();
  if (!pin) return true; // Open if STUDIO_PIN is not configured
  const cookies = parseCookies(req);
  if (verifySessionToken(cookies[STUDIO_COOKIE], "studio")) return true;
  const hdr = req.headers?.["x-studio-pin"];
  return Boolean(hdr && safeEqual(hdr, pin));
}

export function isKioskAuthed(req) {
  const pin = getKioskPin();
  if (!pin) return true; // Public robot screen unless KIOSK_PIN is set
  const cookies = parseCookies(req);
  if (verifySessionToken(cookies[KIOSK_COOKIE], "kiosk")) return true;
  if (isStudioAuthed(req)) return true; // Studio operator automatically unlocks kiosk
  const hdr = req.headers?.["x-kiosk-pin"];
  return Boolean(hdr && safeEqual(hdr, pin));
}

export function checkPin(scope, submittedPin) {
  const target = scope === "studio" ? getStudioPin() : getKioskPin();
  if (!target) return true;
  return safeEqual(String(submittedPin || "").trim(), target);
}

export function setSessionCookie(res, scope) {
  const name = scope === "studio" ? STUDIO_COOKIE : KIOSK_COOKIE;
  const token = createSessionToken(scope);
  const secure = process.env.VERCEL === "1" ? "; Secure" : "";
  const cookie = `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
  appendSetCookie(res, cookie);
}

export function clearSessionCookies(res) {
  appendSetCookie(res, `${STUDIO_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  appendSetCookie(res, `${KIOSK_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function appendSetCookie(res, value) {
  const prev = res.getHeader("Set-Cookie");
  if (!prev) {
    res.setHeader("Set-Cookie", [value]);
  } else if (Array.isArray(prev)) {
    res.setHeader("Set-Cookie", [...prev, value]);
  } else {
    res.setHeader("Set-Cookie", [prev, value]);
  }
}

export function requireStudio(req, res) {
  if (isStudioAuthed(req)) return true;
  res.statusCode = 401;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: false, error: "Studio authentication required", authRequired: "studio" }));
  return false;
}

export function requireKiosk(req, res) {
  if (isKioskAuthed(req)) return true;
  res.statusCode = 401;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ ok: false, error: "Kiosk PIN required", authRequired: "kiosk" }));
  return false;
}

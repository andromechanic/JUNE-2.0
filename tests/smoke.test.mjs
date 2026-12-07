/*
 * End-to-end smoke tests for JUNE 2.0 Cloud API & Studio Auth/Sync
 * Run: npm test
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = 3456;
const BASE = `http://127.0.0.1:${PORT}`;
const STATE_FILE = path.join(process.cwd(), ".june-cloud-state.json");
const HAD_STATE = fs.existsSync(STATE_FILE);
const PREV_STATE = HAD_STATE ? fs.readFileSync(STATE_FILE, "utf8") : null;

async function waitForServer(timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/auth`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("dev-server did not start in time");
}

const proc = spawn(process.execPath, ["dev-server.mjs"], {
  env: {
    ...process.env,
    PORT: String(PORT),
    STUDIO_PIN: "9876",
    AUTH_SECRET: "test-secret-key",
    DEEPSEEK_API_KEY: "sk-dummy-never-leaked",
  },
  stdio: "pipe",
});

try {
  await waitForServer();

  // 1. Static assets & COOP/COEP headers
  for (const route of ["/", "/studio", "/faces/board/", "/core.js", "/voice-client.js", "/tts-worker.js"]) {
    const r = await fetch(`${BASE}${route}`);
    assert.equal(r.status, 200, `GET ${route} should return 200`);
    assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(r.headers.get("cross-origin-embedder-policy"), "credentialless");
  }

  // 2. Runtime config must be accessible (no KIOSK_PIN set) and NEVER leak keys
  const rtRes = await fetch(`${BASE}/api/runtime-config`);
  assert.equal(rtRes.status, 200);
  const rtText = await rtRes.text();
  assert.equal(rtText.includes("sk-dummy-never-leaked"), false, "API key leaked in runtime-config!");
  const rt0 = JSON.parse(rtText);
  assert.equal(rt0.name, "JUNE");
  const initialVersion = rt0.configVersion;

  // 3. Studio auth gate blocks unauthenticated access
  const unauthSettings = await fetch(`${BASE}/api/settings`);
  assert.equal(unauthSettings.status, 401);
  const unauthMem = await fetch(`${BASE}/api/memory`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file: "MEMORY.md", content: "hacked" }),
  });
  assert.equal(unauthMem.status, 401);

  // 4. Wrong PIN rejected, valid PIN returns cookie
  const badLogin = await fetch(`${BASE}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "studio", pin: "0000" }),
  });
  assert.equal(badLogin.status, 401);

  const login = await fetch(`${BASE}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "studio", pin: "9876" }),
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie && setCookie.includes("june_studio="), "Missing signed june_studio cookie");
  const cookieHeader = setCookie.split(";")[0];

  // 5. Authenticated /api/settings never leaks raw DEEPSEEK_API_KEY
  const setRes = await fetch(`${BASE}/api/settings`, { headers: { Cookie: cookieHeader } });
  assert.equal(setRes.status, 200);
  const setText = await setRes.text();
  assert.equal(setText.includes("sk-dummy-never-leaked"), false, "API key leaked in /api/settings!");
  const setJson = JSON.parse(setText);
  assert.equal(setJson.envStatus.deepseekConfigured, true);
  assert.equal(setJson.envStatus.studioPinConfigured, true);

  // 6. Real-time Studio settings update bumps configVersion & propagates to runtime-config
  const upd = await fetch(`${BASE}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ name: "NOVA", speed: 1.15 }),
  });
  assert.equal(upd.status, 200);
  const rt1 = await (await fetch(`${BASE}/api/runtime-config`)).json();
  assert.equal(rt1.name, "NOVA");
  assert.equal(rt1.speed, 1.15);
  assert.ok(rt1.configVersion > initialVersion, "configVersion should increment on Studio save");

  // 7. Identity (AGENTS.md) & Memory note CRUD
  const memList = await (await fetch(`${BASE}/api/memory`, { headers: { Cookie: cookieHeader } })).json();
  assert.ok(memList.files.some((f) => f.path === "AGENTS.md"), "AGENTS.md missing from vault");
  assert.ok(memList.files.some((f) => f.path === "MEMORY.md"), "MEMORY.md missing from vault");

  const saveNote = await fetch(`${BASE}/api/memory`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ file: "notes/smoke_test.md", content: "# Smoke Test\nOK" }),
  });
  assert.equal(saveNote.status, 200);

  const delNote = await fetch(`${BASE}/api/memory`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader },
    body: JSON.stringify({ file: "notes/smoke_test.md" }),
  });
  assert.equal(delNote.status, 200);

  // 8. System prompt builder verification
  const { getAllState } = await import("../api/_lib/store.mjs");
  const { buildSystemPrompt } = await import("../api/_lib/deepseek.mjs");
  const st = await getAllState();
  const sysPrompt = buildSystemPrompt(st);
  assert.ok(sysPrompt.includes("VOICE SESSION"), "System prompt should include VOICE SESSION discipline");

  console.log("ALL CLOUD SMOKE TESTS PASSED (8/8)");
} finally {
  proc.kill();
  if (HAD_STATE && PREV_STATE !== null) {
    fs.writeFileSync(STATE_FILE, PREV_STATE, "utf8");
  } else if (fs.existsSync(STATE_FILE)) {
    fs.unlinkSync(STATE_FILE);
  }
}

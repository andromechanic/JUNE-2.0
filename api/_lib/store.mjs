/*
 * JUNE 2.0 — Persistent Store (Upstash Redis / Vercel KV REST + Local Dev Fallback)
 * Auto-seeds from AGENTS.md and memory/ on first boot.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import fs from "node:fs";
import path from "node:path";

const ROOT_DIR = process.cwd();
const LOCAL_STATE_FILE = path.join(ROOT_DIR, ".june-cloud-state.json");

const STORE_KEY_SETTINGS = "june:cloud:settings:v1";
const STORE_KEY_FILES = "june:cloud:files:v1";
const STORE_KEY_VERSION = "june:cloud:version:v1";

export const DEFAULT_SETTINGS = {
  name: "JUNE",
  badge: "WEGUIDE",
  face: "board",
  ttsEngine: "kokoro", // "kokoro" (WebGPU/WASM in browser) | "webspeech"
  kokoroVoice: "bm_lewis",
  speed: 1.0,
  sttEngine: "webspeech", // "webspeech" | "groq"
  micMode: "ptt", // "ptt" | "open"
  pttKey: "ControlLeft",
  thinkingSound: true,
  subtitles: true,
  greeting: "Hello, I'm June. Hold Left Control and talk to me.",
  greetingOpenMic: "Hello, what are we working on today?",
  disciplineAppend: "",
  // DeepSeek-only LLM configuration (API key stays strictly in env vars)
  model: "deepseek-chat",
  deepModel: "deepseek-reasoner",
  temperature: 0.7,
  maxTokens: 512,
  autoCompactTurns: 16,
  enableWebSearch: true,
  enableMemoryTools: false,
};

let memoryFallback = null;

function getRedisCreds() {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  ).replace(/\/+$/, "");
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    "";
  return url && token ? { url, token } : null;
}

export function getStoreMode() {
  if (getRedisCreds()) return "upstash-redis";
  if (process.env.VERCEL === "1") return "ephemeral-memory";
  return "local-disk";
}

async function redisCmd(...args) {
  const creds = getRedisCreds();
  if (!creds) return null;
  const resp = await fetch(creds.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${creds.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!resp.ok) {
    throw new Error(`Redis REST ${resp.status}: ${await resp.text()}`);
  }
  const json = await resp.json();
  if (json.error) throw new Error(json.error);
  return json.result;
}

function readSeedFile(relPath, fallback = "") {
  try {
    const full = path.join(ROOT_DIR, relPath);
    if (fs.existsSync(full)) {
      return fs.readFileSync(full, "utf8").trim();
    }
  } catch {
    // ignore
  }
  return fallback;
}

function buildInitialFilesSeed() {
  const files = {};
  files["AGENTS.md"] = readSeedFile(
    "AGENTS.md",
    "# June\n\nYou are June — a warm, direct, capable company voice robot. Speak concisely and plainly."
  );
  files["MEMORY.md"] = readSeedFile(
    path.join("memory", "MEMORY.md"),
    "# Core Memory\n\nAdd company facts, guidelines, and context here."
  );
  try {
    const notesDir = path.join(ROOT_DIR, "memory", "notes");
    if (fs.existsSync(notesDir) && fs.statSync(notesDir).isDirectory()) {
      for (const entry of fs.readdirSync(notesDir).sort()) {
        if (!entry.endsWith(".md")) continue;
        const content = fs.readFileSync(path.join(notesDir, entry), "utf8").trim();
        files[`notes/${entry}`] = content;
      }
    }
  } catch {
    // ignore
  }
  return files;
}

function loadLocalState() {
  if (memoryFallback) return memoryFallback;
  if (process.env.VERCEL !== "1" && fs.existsSync(LOCAL_STATE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(LOCAL_STATE_FILE, "utf8"));
      memoryFallback = {
        version: Number(parsed.version) || 1,
        settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
        files: parsed.files && typeof parsed.files === "object" ? parsed.files : buildInitialFilesSeed(),
      };
      return memoryFallback;
    } catch {
      // fall through to seed
    }
  }
  memoryFallback = {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    files: buildInitialFilesSeed(),
  };
  saveLocalState(memoryFallback);
  return memoryFallback;
}

function saveLocalState(state) {
  memoryFallback = state;
  if (process.env.VERCEL === "1") return;
  try {
    fs.writeFileSync(LOCAL_STATE_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    // ignore if read-only
  }
}

export async function getAllState() {
  const creds = getRedisCreds();
  if (!creds) {
    return loadLocalState();
  }

  const [rawSettings, rawFiles, rawVersion] = await Promise.all([
    redisCmd("GET", STORE_KEY_SETTINGS),
    redisCmd("GET", STORE_KEY_FILES),
    redisCmd("GET", STORE_KEY_VERSION),
  ]);

  let settings = null;
  let files = null;
  let version = Number(rawVersion) || 0;

  if (rawSettings) {
    try {
      settings = { ...DEFAULT_SETTINGS, ...JSON.parse(rawSettings) };
    } catch {
      settings = null;
    }
  }
  if (rawFiles) {
    try {
      files = JSON.parse(rawFiles);
    } catch {
      files = null;
    }
  }

  let seeded = false;
  if (!settings) {
    settings = { ...DEFAULT_SETTINGS };
    seeded = true;
  }
  if (!files || typeof files !== "object") {
    files = buildInitialFilesSeed();
    seeded = true;
  }
  if (!version) {
    version = 1;
    seeded = true;
  }

  if (seeded) {
    await Promise.all([
      redisCmd("SET", STORE_KEY_SETTINGS, JSON.stringify(settings)),
      redisCmd("SET", STORE_KEY_FILES, JSON.stringify(files)),
      redisCmd("SET", STORE_KEY_VERSION, String(version)),
    ]);
  }

  return { version, settings, files };
}

export async function updateSettings(patch) {
  const state = await getAllState();
  const next = { ...state.settings };
  const allowed = Object.keys(DEFAULT_SETTINGS);
  for (const k of allowed) {
    if (k in patch && patch[k] !== undefined) {
      next[k] = patch[k];
    }
  }
  // Clamp numeric tuning values safely
  next.speed = Math.max(0.6, Math.min(1.8, Number(next.speed) || 1.0));
  next.temperature = Math.max(0, Math.min(1.5, Number(next.temperature) ?? 0.7));
  next.maxTokens = Math.max(64, Math.min(4096, Number(next.maxTokens) || 512));
  next.autoCompactTurns = Math.max(4, Math.min(50, Number(next.autoCompactTurns) || 16));
  if (!["kokoro", "webspeech"].includes(next.ttsEngine)) next.ttsEngine = "kokoro";
  if (!["webspeech", "groq"].includes(next.sttEngine)) next.sttEngine = "webspeech";
  if (!["ptt", "open"].includes(next.micMode)) next.micMode = "ptt";

  const nextVersion = (Number(state.version) || 1) + 1;
  if (getRedisCreds()) {
    await Promise.all([
      redisCmd("SET", STORE_KEY_SETTINGS, JSON.stringify(next)),
      redisCmd("SET", STORE_KEY_VERSION, String(nextVersion)),
    ]);
  } else {
    saveLocalState({ ...state, settings: next, version: nextVersion });
  }
  return { settings: next, version: nextVersion };
}

export function normalizeVaultPath(fileRel) {
  const clean = String(fileRel || "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (clean === "AGENTS.md" || clean === "MEMORY.md") return clean;
  if (clean.startsWith("notes/") && !clean.includes("..")) {
    const base = clean.slice("notes/".length).replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!base) return null;
    return "notes/" + (base.endsWith(".md") ? base : `${base}.md`);
  }
  return null;
}

export async function saveVaultFile(fileRel, content) {
  const norm = normalizeVaultPath(fileRel);
  if (!norm) throw new Error("Invalid vault file path");
  const state = await getAllState();
  const nextFiles = { ...state.files, [norm]: String(content ?? "") };
  const nextVersion = (Number(state.version) || 1) + 1;

  if (getRedisCreds()) {
    await Promise.all([
      redisCmd("SET", STORE_KEY_FILES, JSON.stringify(nextFiles)),
      redisCmd("SET", STORE_KEY_VERSION, String(nextVersion)),
    ]);
  } else {
    saveLocalState({ ...state, files: nextFiles, version: nextVersion });
  }
  return { file: norm, version: nextVersion };
}

export async function deleteVaultFile(fileRel) {
  const norm = normalizeVaultPath(fileRel);
  if (!norm || !norm.startsWith("notes/")) {
    throw new Error("Only topic notes under notes/ can be deleted");
  }
  const state = await getAllState();
  if (!(norm in state.files)) {
    throw new Error("Note not found");
  }
  const nextFiles = { ...state.files };
  delete nextFiles[norm];
  const nextVersion = (Number(state.version) || 1) + 1;

  if (getRedisCreds()) {
    await Promise.all([
      redisCmd("SET", STORE_KEY_FILES, JSON.stringify(nextFiles)),
      redisCmd("SET", STORE_KEY_VERSION, String(nextVersion)),
    ]);
  } else {
    saveLocalState({ ...state, files: nextFiles, version: nextVersion });
  }
  return { file: norm, version: nextVersion };
}

export function listVaultFiles(filesMap) {
  const out = [];
  if ("AGENTS.md" in filesMap) {
    out.push({
      name: "AGENTS.md",
      path: "AGENTS.md",
      type: "identity",
      content: filesMap["AGENTS.md"] || "",
    });
  }
  out.push({
    name: "MEMORY.md",
    path: "MEMORY.md",
    type: "core",
    content: filesMap["MEMORY.md"] || "",
  });
  const noteKeys = Object.keys(filesMap)
    .filter((k) => k.startsWith("notes/"))
    .sort();
  for (const k of noteKeys) {
    out.push({
      name: k.slice("notes/".length),
      path: k,
      type: "note",
      content: filesMap[k] || "",
    });
  }
  return out;
}

export function buildPublicRuntimeConfig(state) {
  const s = state.settings;
  const keyLabel = String(s.pttKey || "ControlLeft")
    .replace("ControlLeft", "Left Control")
    .replace("ControlRight", "Right Control")
    .replace("ShiftLeft", "Left Shift")
    .replace("ShiftRight", "Right Shift")
    .replace("AltLeft", "Left Alt")
    .replace("Space", "Spacebar");

  return {
    configVersion: state.version,
    name: s.name || "JUNE",
    badge: s.badge || "",
    face: s.face || "board",
    ttsEngine: s.ttsEngine || "kokoro",
    kokoroVoice: s.kokoroVoice || "bm_lewis",
    speed: s.speed || 1.0,
    sttEngine: s.sttEngine || "webspeech",
    sttAvailable: {
      webspeech: true,
      groq: Boolean(process.env.GROQ_API_KEY),
    },
    micMode: s.micMode || "ptt",
    pttKey: s.pttKey || "ControlLeft",
    pttKeyLabel: keyLabel,
    thinkingSound: Boolean(s.thinkingSound),
    subtitles: s.subtitles !== false,
    greeting: String(s.greeting || "").replace("{name}", s.name || "June").replace("{ptt_key}", keyLabel),
    greetingOpenMic: String(s.greetingOpenMic || "").replace("{name}", s.name || "June"),
    model: s.model || "deepseek-chat",
    deepModel: s.deepModel || "deepseek-reasoner",
  };
}

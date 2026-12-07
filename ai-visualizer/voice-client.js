/*
 * JUNE 2.0 — Browser Voice Client (Cloud Mode)
 * - 60fps Web Audio AnalyserNode -> AV.setLiveBus() (replaces .voice_* polling)
 * - Pipelined Kokoro-JS WebGPU/WASM TTS worker + instant Web Speech fallback
 * - Desktop PTT (KeyboardEvent.code / hold button) + Hands-Free VAD
 * - Web Speech API ($0) or Groq Whisper (/api/stt)
 * - Real-time Studio sync via /api/runtime-config configVersion
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const AV = window.AV;

let cfg = {
  configVersion: 0,
  name: "JUNE",
  badge: "",
  face: "board",
  ttsEngine: "kokoro",
  kokoroVoice: "bm_lewis",
  speed: 1.0,
  sttEngine: "webspeech",
  sttAvailable: { webspeech: true, groq: false },
  micMode: "ptt",
  pttKey: "ControlLeft",
  pttKeyLabel: "Left Control",
  thinkingSound: true,
  subtitles: true,
  greeting: "Hello, I'm June. Hold Left Control and talk to me.",
  greetingOpenMic: "Hello, what are we working on today?",
};

let mode = "fast"; // "fast" | "deep"
let history = [];
let appState = "idle"; // idle | listening | thinking | speaking
let activeAbort = null;
let turnEpoch = 0;

// Web Audio 60fps analyser state
let audioCtx = null;
let analyser = null;
let analyserBuf = null;
let nextPlayTime = 0;
let activeSources = new Set();
let activeUtterance = null;
let speechSimActive = false;

// TTS worker state
let ttsWorker = null;
let ttsStatus = "idle"; // idle | loading | ready | error
let ttsProgress = 0;
let ttsJobSeq = 0;
const pendingTts = new Map();

// Input / Recognition state
let pttHeld = false;
let rec = null;
let recTranscript = "";
let recInterim = "";
let mediaRec = null;
let mediaChunks = [];
let micStream = null;
let greeted = false;

// ------------------------------------------------------------------ //
//  DOM HUD                                                           //
// ------------------------------------------------------------------ //
const style = document.createElement("style");
style.textContent = `
  #june-hud {
    position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%);
    z-index: 60; display: flex; flex-direction: column; align-items: center; gap: 8px;
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
    max-width: min(760px, 94vw); width: auto;
  }
  #june-sub {
    background: rgba(6, 12, 18, 0.84); border: 1px solid rgba(0, 240, 255, 0.25);
    color: #e6f7f9; padding: 8px 16px; border-radius: 10px; font-size: 13px;
    line-height: 1.45; backdrop-filter: blur(10px); text-align: center;
    max-width: 680px; display: none; box-shadow: 0 8px 28px rgba(0,0,0,0.45);
  }
  #june-bar {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: center;
    background: rgba(7, 13, 22, 0.86); border: 1px solid rgba(61, 220, 132, 0.28);
    padding: 7px 12px; border-radius: 999px; backdrop-filter: blur(12px);
    box-shadow: 0 10px 30px rgba(0,0,0,0.5);
  }
  .jh-btn {
    border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05);
    color: #dbeafe; border-radius: 999px; padding: 6px 13px; font-size: 12px;
    font-weight: 600; cursor: pointer; user-select: none; transition: all 0.15s;
  }
  .jh-btn:hover { border-color: #00f0ff; color: #00f0ff; }
  .jh-btn.primary {
    background: rgba(0, 240, 255, 0.16); border-color: rgba(0, 240, 255, 0.45);
    color: #00f0ff;
  }
  .jh-btn.listening {
    background: rgba(16, 185, 129, 0.28); border-color: #34d399; color: #6ee7b7;
    box-shadow: 0 0 18px rgba(16, 185, 129, 0.45);
  }
  .jh-btn.danger {
    background: rgba(239, 68, 68, 0.2); border-color: rgba(239, 68, 68, 0.5); color: #fca5a5;
  }
  #june-status {
    font-size: 11px; color: #94a3b8; letter-spacing: 0.04em; padding: 0 6px;
  }
  #june-type-form { display: none; gap: 6px; align-items: center; }
  #june-type-form.open { display: flex; }
  #june-type-input {
    background: rgba(0,0,0,0.5); border: 1px solid rgba(0,240,255,0.35); color: #fff;
    border-radius: 999px; padding: 5px 12px; font-size: 12px; outline: none; width: 220px;
  }
  #june-pin-gate {
    position: fixed; inset: 0; background: rgba(4, 8, 14, 0.94); z-index: 200;
    display: none; align-items: center; justify-content: center;
    font-family: 'Inter', sans-serif;
  }
  #june-pin-gate.show { display: flex; }
  .jp-card {
    background: #0f172a; border: 1px solid rgba(0,240,255,0.35); border-radius: 14px;
    padding: 24px; width: 340px; color: #f1f5f9; text-align: center;
  }
`;
document.head.appendChild(style);

const hud = document.createElement("div");
hud.id = "june-hud";
hud.innerHTML = `
  <div id="june-sub"></div>
  <div id="june-bar">
    <button class="jh-btn primary" id="jh-talk">Hold Left Control to Talk</button>
    <button class="jh-btn" id="jh-mode" title="Toggle PTT / Hands-Free">PTT</button>
    <button class="jh-btn" id="jh-model" title="Toggle Fast / Deep Model">Fast</button>
    <button class="jh-btn" id="jh-type-btn" title="Type a message">Type</button>
    <form id="june-type-form">
      <input id="june-type-input" placeholder="Type & press Enter..." autocomplete="off" />
    </form>
    <button class="jh-btn danger" id="jh-stop" style="display:none;">Stop</button>
    <span id="june-status">TTS loading...</span>
  </div>
`;
document.body.appendChild(hud);

const pinGate = document.createElement("div");
pinGate.id = "june-pin-gate";
pinGate.innerHTML = `
  <div class="jp-card">
    <h3 style="margin-bottom:8px;">Robot Terminal Locked</h3>
    <p style="font-size:12px;color:#94a3b8;margin-bottom:14px;">Enter Kiosk PIN to activate voice.</p>
    <form id="jp-form" style="display:flex;flex-direction:column;gap:10px;">
      <input id="jp-input" type="password" placeholder="KIOSK_PIN" style="padding:9px 12px;border-radius:8px;border:1px solid #334155;background:#020617;color:#fff;outline:none;">
      <div id="jp-err" style="font-size:12px;color:#f87171;min-height:16px;"></div>
      <button type="submit" class="jh-btn primary" style="padding:9px;">Unlock</button>
    </form>
  </div>
`;
document.body.appendChild(pinGate);

const subEl = document.getElementById("june-sub");
const talkBtn = document.getElementById("jh-talk");
const modeBtn = document.getElementById("jh-mode");
const modelBtn = document.getElementById("jh-model");
const typeBtn = document.getElementById("jh-type-btn");
const typeForm = document.getElementById("june-type-form");
const typeInput = document.getElementById("june-type-input");
const stopBtn = document.getElementById("jh-stop");
const statusEl = document.getElementById("june-status");

function setSubtitle(text) {
  if (!cfg.subtitles || !text) {
    subEl.style.display = "none";
    subEl.textContent = "";
    return;
  }
  subEl.textContent = text;
  subEl.style.display = "block";
}

function updateHud() {
  talkBtn.classList.toggle("listening", appState === "listening");
  if (appState === "listening") {
    talkBtn.textContent = "Listening...";
  } else if (cfg.micMode === "open") {
    talkBtn.textContent = "Hands-Free Active (Hold to Force)";
  } else {
    talkBtn.textContent = `Hold ${cfg.pttKeyLabel || cfg.pttKey} to Talk`;
  }
  modeBtn.textContent = cfg.micMode === "open" ? "Hands-Free" : "PTT";
  modelBtn.textContent = mode === "deep" ? "Deep" : "Fast";
  stopBtn.style.display = (appState === "thinking" || appState === "speaking") ? "inline-block" : "none";

  if (cfg.ttsEngine === "webspeech") {
    statusEl.textContent = "WebSpeech";
  } else if (ttsStatus === "ready") {
    statusEl.textContent = "Kokoro Ready";
  } else if (ttsStatus === "loading") {
    statusEl.textContent = ttsProgress > 0 ? `Kokoro ${ttsProgress}%` : "Kokoro Loading...";
  } else if (ttsStatus === "error") {
    statusEl.textContent = "Fallback Voice";
  } else {
    statusEl.textContent = "Ready";
  }
}

// ------------------------------------------------------------------ //
//  60fps Web Audio Analyser Loop -> AV.setLiveBus                     //
// ------------------------------------------------------------------ //
function ensureAudioCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.connect(audioCtx.destination);
    analyserBuf = new Float32Array(analyser.fftSize);
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function rafBusLoop(ts) {
  const samples = new Array(64).fill(0);
  let level = 0;

  if (appState === "speaking") {
    if (analyser && analyserBuf && activeSources.size > 0) {
      analyser.getFloatTimeDomainData(analyserBuf);
      let sum = 0;
      const step = Math.floor(analyserBuf.length / 64) || 1;
      for (let i = 0; i < 64; i++) {
        const v = analyserBuf[Math.min(analyserBuf.length - 1, i * step)] || 0;
        samples[i] = v * 32767;
        sum += v * v;
      }
      level = Math.min(1, Math.sqrt(sum / 64) * 3.2);
    } else if (speechSimActive) {
      const t = ts / 1000;
      const env = 0.45 + 0.4 * Math.abs(Math.sin(t * 7.2));
      for (let i = 0; i < 64; i++) {
        samples[i] = (Math.sin(i * 0.45 + t * 11) * 0.6 + Math.sin(i * 1.3 - t * 15) * 0.4) * 14000 * env;
      }
      level = env;
    }
  }

  AV?.setLiveBus?.({
    state: appState,
    level,
    samples,
    alert: false,
    loading: false,
  });

  requestAnimationFrame(rafBusLoop);
}
requestAnimationFrame(rafBusLoop);

// ------------------------------------------------------------------ //
//  Kokoro-JS TTS Worker + Pipelined Audio Queue                       //
// ------------------------------------------------------------------ //
function initTtsWorker() {
  if (ttsWorker) return;
  ttsWorker = new Worker("/tts-worker.js", { type: "module" });
  ttsWorker.onmessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type === "status") {
      ttsStatus = msg.status;
      if (typeof msg.progress === "number") ttsProgress = msg.progress;
      updateHud();
    } else if (msg.type === "audio") {
      const cb = pendingTts.get(msg.id);
      if (cb) {
        pendingTts.delete(msg.id);
        cb(msg);
      }
    }
  };
  if (cfg.ttsEngine === "kokoro") {
    ttsWorker.postMessage({ type: "init" });
  }
}

function synthKokoro(text) {
  return new Promise((resolve) => {
    const id = ++ttsJobSeq;
    pendingTts.set(id, resolve);
    ttsWorker.postMessage({
      type: "generate",
      id,
      text,
      voice: cfg.kokoroVoice || "bm_lewis",
      speed: cfg.speed || 1.0,
    });
  });
}

function playPcm(samples, sampleRate, myEpoch) {
  return new Promise((resolve) => {
    if (myEpoch !== turnEpoch) return resolve();
    const ctx = ensureAudioCtx();
    const buf = ctx.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(analyser);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.015, nextPlayTime);
    nextPlayTime = startAt + buf.duration;

    activeSources.add(src);
    src.onended = () => {
      activeSources.delete(src);
      resolve();
    };
    src.start(startAt);
  });
}

function speakWebSpeech(text, myEpoch) {
  return new Promise((resolve) => {
    if (myEpoch !== turnEpoch || !("speechSynthesis" in window)) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = cfg.speed || 1.0;
    activeUtterance = u;
    speechSimActive = true;
    u.onend = () => {
      speechSimActive = false;
      activeUtterance = null;
      resolve();
    };
    u.onerror = () => {
      speechSimActive = false;
      activeUtterance = null;
      resolve();
    };
    window.speechSynthesis.speak(u);
  });
}

class PipelinedSpeaker {
  constructor(epoch) {
    this.epoch = epoch;
    this.queue = Promise.resolve();
    this.started = false;
  }

  enqueue(text) {
    if (!text || this.epoch !== turnEpoch) return;
    const useKokoro = cfg.ttsEngine === "kokoro" && ttsStatus === "ready";
    // Start synthesis IMMEDIATELY in parallel while previous sentence is playing!
    const synthPromise = useKokoro ? synthKokoro(text) : null;

    this.queue = this.queue.then(async () => {
      if (this.epoch !== turnEpoch) return;
      if (!this.started) {
        this.started = true;
        appState = "speaking";
        updateHud();
      }
      if (synthPromise) {
        const res = await synthPromise;
        if (this.epoch !== turnEpoch) return;
        if (res.ok && res.samples?.length) {
          await playPcm(res.samples, res.sampleRate, this.epoch);
          return;
        }
      }
      await speakWebSpeech(text, this.epoch);
    });
  }

  async finish() {
    await this.queue;
    if (this.epoch === turnEpoch) {
      appState = "idle";
      updateHud();
      if (cfg.micMode === "open") startHandsFreeLoop();
    }
  }
}

function bargeIn() {
  turnEpoch++;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  for (const s of activeSources) {
    try { s.stop(); } catch {}
  }
  activeSources.clear();
  nextPlayTime = 0;
  speechSimActive = false;
  if ("speechSynthesis" in window) {
    try { window.speechSynthesis.cancel(); } catch {}
  }
  activeUtterance = null;
  if (appState !== "listening") {
    appState = "idle";
    updateHud();
  }
}

// ------------------------------------------------------------------ //
//  Voice Console Commands + DeepSeek SSE Chat                         //
// ------------------------------------------------------------------ //
function handleVoiceCommand(text) {
  const norm = text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (["clear the session", "clear context", "fresh slate", "slash clear"].includes(norm)) {
    history = [];
    speakQuick("Session cleared.");
    return true;
  }
  if (["switch to the deep model", "use the deep model"].includes(norm)) {
    mode = "deep";
    updateHud();
    speakQuick("Switched to the deep reasoning model.");
    return true;
  }
  if (["switch to the fast model", "use the fast model", "back to the fast model"].includes(norm)) {
    mode = "fast";
    updateHud();
    speakQuick("Back to the fast model.");
    return true;
  }
  if (["go hands free", "hands free mode", "open mic"].includes(norm)) {
    cfg.micMode = "open";
    updateHud();
    speakQuick("Hands free mode active.");
    return true;
  }
  if (["push to talk", "push to talk mode", "back to push to talk"].includes(norm)) {
    cfg.micMode = "ptt";
    stopRecognition();
    updateHud();
    speakQuick("Push to talk mode active.");
    return true;
  }
  const m = norm.match(/^switch face to (board|neural|radial|rain)$/);
  if (m) {
    location.href = `/faces/${m[1]}/`;
    return true;
  }
  return false;
}

function speakQuick(text) {
  bargeIn();
  const speaker = new PipelinedSpeaker(turnEpoch);
  setSubtitle(text);
  speaker.enqueue(text);
  speaker.finish();
}

async function sendUtterance(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return;
  if (handleVoiceCommand(text)) return;

  bargeIn();
  const myEpoch = turnEpoch;
  appState = "thinking";
  updateHud();
  setSubtitle("You: " + text);

  history.push({ role: "user", content: text });
  activeAbort = new AbortController();
  const speaker = new PipelinedSpeaker(myEpoch);
  let assistantText = "";

  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: history, mode }),
      signal: activeAbort.signal,
    });

    if (resp.status === 401) {
      pinGate.classList.add("show");
      appState = "idle";
      updateHud();
      return;
    }
    if (!resp.ok || !resp.body) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let sseBuf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done || myEpoch !== turnEpoch) break;
      sseBuf += dec.decode(value, { stream: true });
      const frames = sseBuf.split("\n\n");
      sseBuf = frames.pop() || "";

      for (const f of frames) {
        const evL = f.split("\n").find((l) => l.startsWith("event:"));
        const dtL = f.split("\n").find((l) => l.startsWith("data:"));
        if (!evL || !dtL) continue;
        const ev = evL.slice(6).trim();
        let data = {};
        try { data = JSON.parse(dtL.slice(5).trim()); } catch {}

        if (ev === "meta" && data.configVersion && data.configVersion !== cfg.configVersion) {
          syncRuntimeConfig();
        } else if (ev === "chunk" && data.text) {
          speaker.enqueue(data.text);
        } else if (ev === "delta" && data.text) {
          assistantText += data.text;
          setSubtitle(assistantText);
        } else if (ev === "done") {
          if (Array.isArray(data.compactedHistory)) {
            history = data.compactedHistory;
          }
          if (data.fullText) assistantText = data.fullText;
        } else if (ev === "error") {
          speaker.enqueue(data.message || "Sorry, I hit a server error.");
        }
      }
    }

    if (myEpoch === turnEpoch && assistantText) {
      history.push({ role: "assistant", content: assistantText });
    }
    await speaker.finish();
  } catch (e) {
    if (e?.name !== "AbortError" && myEpoch === turnEpoch) {
      setSubtitle("Error: " + e.message);
      speaker.enqueue("Sorry, I could not reach my brain service.");
      await speaker.finish();
    }
  } finally {
    activeAbort = null;
  }
}

// ------------------------------------------------------------------ //
//  STT: Web Speech API + Optional Groq Whisper                        //
// ------------------------------------------------------------------ //
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

function stopRecognition() {
  if (rec) {
    try { rec.onend = null; rec.stop(); } catch {}
    rec = null;
  }
}

async function startMicCapture() {
  ensureAudioCtx();
  bargeIn();
  appState = "listening";
  updateHud();
  recTranscript = "";
  recInterim = "";

  if (cfg.sttEngine === "groq" && cfg.sttAvailable?.groq) {
    try {
      if (!micStream) {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      }
      mediaChunks = [];
      mediaRec = new MediaRecorder(micStream);
      mediaRec.ondataavailable = (e) => { if (e.data.size > 0) mediaChunks.push(e.data); };
      mediaRec.start(100);
      setSubtitle("Listening (Groq Whisper)...");
      return;
    } catch (e) {
      setSubtitle("Mic access denied: " + e.message);
      appState = "idle";
      updateHud();
      return;
    }
  }

  if (!SR) {
    setSubtitle("SpeechRecognition requires Chrome/Edge. Use Type or enable Groq STT in Studio.");
    appState = "idle";
    updateHud();
    return;
  }

  stopRecognition();
  rec = new SR();
  rec.lang = "en-US";
  rec.interimResults = true;
  rec.continuous = true;
  rec.onresult = (e) => {
    let fin = "";
    let intr = "";
    for (let i = 0; i < e.results.length; i++) {
      if (e.results[i].isFinal) fin += e.results[i][0].transcript + " ";
      else intr += e.results[i][0].transcript;
    }
    recTranscript = fin.trim();
    recInterim = intr.trim();
    const preview = (recTranscript + " " + recInterim).trim();
    if (preview) setSubtitle("You: " + preview);
  };
  rec.onerror = (e) => {
    if (e.error !== "no-speech" && e.error !== "aborted") {
      setSubtitle("Mic error: " + e.error);
    }
  };
  try {
    rec.start();
  } catch {}
}

async function stopMicCaptureAndSend() {
  if (cfg.sttEngine === "groq" && mediaRec && mediaRec.state !== "inactive") {
    const blob = await new Promise((resolve) => {
      mediaRec.onstop = () => resolve(new Blob(mediaChunks, { type: mediaRec.mimeType || "audio/webm" }));
      mediaRec.stop();
    });
    mediaRec = null;
    if (blob.size < 1500) {
      appState = "idle";
      updateHud();
      return;
    }
    appState = "thinking";
    updateHud();
    const r = await fetch("/api/stt", {
      method: "POST",
      headers: { "Content-Type": blob.type || "audio/webm" },
      body: blob,
    });
    const d = await r.json().catch(() => ({}));
    if (d.text) await sendUtterance(d.text);
    else { appState = "idle"; updateHud(); }
    return;
  }

  if (rec) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      rec.onend = done;
      try { rec.stop(); } catch { done(); }
      setTimeout(done, 250);
    });
    rec = null;
  }

  const finalTxt = (recTranscript || recInterim).trim();
  recTranscript = "";
  recInterim = "";
  if (finalTxt) {
    await sendUtterance(finalTxt);
  } else {
    appState = "idle";
    updateHud();
  }
}

function startHandsFreeLoop() {
  if (cfg.micMode !== "open" || appState !== "idle" || pttHeld) return;
  if (!SR) return;
  stopRecognition();
  rec = new SR();
  rec.lang = "en-US";
  rec.interimResults = true;
  rec.continuous = false;
  rec.onresult = (e) => {
    let fin = "";
    let intr = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) fin += e.results[i][0].transcript;
      else intr += e.results[i][0].transcript;
    }
    if (intr) {
      appState = "listening";
      updateHud();
      setSubtitle("You: " + intr);
    }
    if (fin.trim()) {
      stopRecognition();
      sendUtterance(fin.trim());
    }
  };
  rec.onend = () => {
    if (cfg.micMode === "open" && appState === "idle" && !pttHeld) {
      setTimeout(startHandsFreeLoop, 250);
    }
  };
  try { rec.start(); } catch {}
}

// ------------------------------------------------------------------ //
//  Event Bindings & Real-Time Studio Sync                             //
// ------------------------------------------------------------------ //
addEventListener("keydown", (e) => {
  if (document.activeElement === typeInput || document.activeElement?.id === "jp-input") return;
  if (e.code === cfg.pttKey && !e.repeat && !pttHeld) {
    e.preventDefault();
    pttHeld = true;
    startMicCapture();
  }
});

addEventListener("keyup", (e) => {
  if (e.code === cfg.pttKey && pttHeld) {
    e.preventDefault();
    pttHeld = false;
    stopMicCaptureAndSend();
  }
});

talkBtn.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  if (!pttHeld) {
    pttHeld = true;
    startMicCapture();
  }
});
const releaseBtn = () => {
  if (pttHeld) {
    pttHeld = false;
    stopMicCaptureAndSend();
  }
};
talkBtn.addEventListener("pointerup", releaseBtn);
talkBtn.addEventListener("pointercancel", releaseBtn);

modeBtn.addEventListener("click", () => {
  cfg.micMode = cfg.micMode === "open" ? "ptt" : "open";
  if (cfg.micMode === "open") startHandsFreeLoop();
  else stopRecognition();
  updateHud();
});

modelBtn.addEventListener("click", () => {
  mode = mode === "fast" ? "deep" : "fast";
  updateHud();
});

typeBtn.addEventListener("click", () => {
  typeForm.classList.toggle("open");
  if (typeForm.classList.contains("open")) typeInput.focus();
});

typeForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const txt = typeInput.value.trim();
  if (!txt) return;
  typeInput.value = "";
  ensureAudioCtx();
  sendUtterance(txt);
});

stopBtn.addEventListener("click", () => bargeIn());

function currentFaceId() {
  const m = location.pathname.match(/\/faces\/([^/]+)/);
  return m ? m[1] : null;
}

async function syncRuntimeConfig(initial = false) {
  try {
    const r = await fetch("/api/runtime-config", { cache: "no-store" });
    if (r.status === 401) {
      pinGate.classList.add("show");
      return;
    }
    if (!r.ok) return;
    const next = await r.json();
    const changed = next.configVersion !== cfg.configVersion;
    const faceChanged = !initial && next.face && currentFaceId() && next.face !== currentFaceId();
    cfg = { ...cfg, ...next };
    if (changed || initial) {
      AV?.applyConfig?.(cfg);
      updateHud();
      if (faceChanged) {
        location.href = `/faces/${cfg.face}/`;
        return;
      }
      if (!greeted) {
        greeted = true;
        const g = cfg.micMode === "open" && cfg.greetingOpenMic ? cfg.greetingOpenMic : cfg.greeting;
        if (g) setSubtitle(g);
        if (cfg.micMode === "open") startHandsFreeLoop();
      }
    }
  } catch {
    // keep running with existing config
  }
}

document.getElementById("jp-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const pin = document.getElementById("jp-input").value;
  const r = await fetch("/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope: "kiosk", pin }),
  });
  if (r.ok) {
    pinGate.classList.remove("show");
    syncRuntimeConfig(true);
  } else {
    document.getElementById("jp-err").textContent = "Invalid Kiosk PIN";
  }
});

initTtsWorker();
syncRuntimeConfig(true);
setInterval(() => {
  if (appState === "idle") syncRuntimeConfig(false);
}, 4000);

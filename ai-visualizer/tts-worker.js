/*
 * JUNE 2.0 — In-Browser Kokoro TTS Web Worker (WebGPU with WASM fallback)
 * Downloads & caches Kokoro-82M q8 (~85MB) once in browser storage, $0 server cost.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

let tts = null;
let loadingPromise = null;
let activeDevice = "unknown";

async function ensureModel() {
  if (tts) return tts;
  if (loadingPromise) return loadingPromise;

  loadingPromise = (async () => {
    self.postMessage({ type: "status", status: "loading", progress: 0 });
    const { KokoroTTS } = await import(
      "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.min.js"
    );
    const modelId = "onnx-community/Kokoro-82M-v1.0-ONNX";

    const progressCb = (p) => {
      if (p && typeof p.progress === "number") {
        self.postMessage({
          type: "status",
          status: "loading",
          progress: Math.round(p.progress),
        });
      }
    };

    const hasWebGPU = typeof navigator !== "undefined" && "gpu" in navigator;
    if (hasWebGPU) {
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          tts = await KokoroTTS.from_pretrained(modelId, {
            dtype: "q8",
            device: "webgpu",
            progress_callback: progressCb,
          });
          activeDevice = "webgpu";
          self.postMessage({ type: "status", status: "ready", device: activeDevice });
          return tts;
        }
      } catch (e) {
        // Fall back to WASM cleanly
      }
    }

    tts = await KokoroTTS.from_pretrained(modelId, {
      dtype: "q8",
      device: "wasm",
      progress_callback: progressCb,
    });
    activeDevice = "wasm";
    self.postMessage({ type: "status", status: "ready", device: activeDevice });
    return tts;
  })();

  try {
    return await loadingPromise;
  } catch (err) {
    loadingPromise = null;
    self.postMessage({ type: "status", status: "error", error: err?.message || String(err) });
    throw err;
  }
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === "init") {
    try {
      await ensureModel();
    } catch {
      // status message already posted
    }
    return;
  }

  if (msg.type === "generate") {
    const { id, text, voice = "bm_lewis", speed = 1.0 } = msg;
    try {
      const model = await ensureModel();
      const out = await model.generate(text, { voice, speed });
      const pcm = out.audio instanceof Float32Array ? out.audio : new Float32Array(out.audio);
      const sr = out.sampling_rate || 24000;
      self.postMessage(
        { type: "audio", id, ok: true, samples: pcm, sampleRate: sr, device: activeDevice },
        [pcm.buffer]
      );
    } catch (err) {
      self.postMessage({
        type: "audio",
        id,
        ok: false,
        error: err?.message || String(err),
      });
    }
  }
};

# June

**June** is a local-first personal voice AI assistant built by assembling four open-source components: a **brain** (Ollama or DeepSeek), a **voice line** (`backtalk` with Whisper STT + Kokoro TTS), an **animated face & Studio UI** (`ai-visualizer`), and **persistent Markdown memory** (`memory/`).

> *"Hello, what are we working on today?"*

---

## 1. How It Works (Architecture)

June runs as three cooperating local processes on your machine:

```
┌─────────────────────────────────────────────────────────────────────────┐
│  1. Microphone ──► webrtcvad + faster-whisper (STT)                     │
│                          │                                              │
│                          ▼                                              │
│  2. backtalk (main.py + brain.py)                                       │
│     • Loads AGENTS.md + memory/MEMORY.md + memory/notes/*.md            │
│     • Checks backtalk.json for live config changes (hot-reload)         │
│     • Streams reply from Ollama (local) or DeepSeek (cloud)             │
│                          │                                              │
│                          ▼                                              │
│  3. Kokoro ONNX (TTS) ──► Speakers (sounddevice)                        │
│     • Writes .voice_state & .voice_waveform to backtalk/                │
└──────────────────────────┬──────────────────────────────────────────────┘
                           │ (file-based signal bus)
                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  ai-visualizer (server.py on http://127.0.0.1:8790)                     │
│  • Streams live state (idle / listening / thinking / speaking) via SSE  │
│  • Serves animated faces (/faces/board/, neural, radial, rain)          │
│  • Serves June Studio (/dashboard) for Memory & Provider management     │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. What Is Used Behind the Scenes

| Layer | Technology / Component | Role |
|---|---|---|
| **Brain (Local)** | **Ollama** (`http://localhost:11434/v1`) | Runs local LLMs (`june-fast`, `qwen3.5:4b`) with zero API cost. (`june-fast` is `lfm3:1.7b` built from `models/Modelfile.june-fast`; to recreate it run `ollama create june-fast -f models/Modelfile.june-fast`.) |
| **Brain (Cloud)** | **DeepSeek** (`https://api.deepseek.com/v1`) | Runs `deepseek-flash` via OpenAI-compatible streaming API (`openai` Python SDK). |
| **Hearing (STT)** | **faster-whisper** (`small.en` on CPU) + **webrtcvad** | Local speech-to-text with voice-activity detection, echo gating, and punctuation filtering. |
| **Speaking (TTS)** | **Kokoro ONNX** (`kokoro-onnx`, voice `bm_lewis`) | Local neural text-to-speech synthesized sentence-by-sentence as the LLM streams. |
| **Audio I/O** | **sounddevice** + **numpy** | Captures 16 kHz mono mic frames and plays synthesized speech to speakers. |
| **Hotkey Listener** | **pynput** (`backtalk/ptt.py`) | Global keyboard hook for the Push-to-Talk key (`home` by default). |
| **Face & Studio** | **ai-visualizer** (`server.py`, Python stdlib HTTP + SSE) | Serves animated WebGL/Canvas faces and the Studio web UI on `http://127.0.0.1:8790`. |
| **Memory** | Plain Markdown (`AGENTS.md`, `memory/MEMORY.md`, `memory/notes/*.md`) | Injected directly into June's system prompt; editable in June Studio or any editor. |
| **Package Manager** | **uv** (Python 3.11 `.venv` inside `backtalk/`) | Manages all Python dependencies cleanly. |

---

## 3. How to Start It

### Option A: Start Everything (Face + Voice + Ollama)
Double-click `start.bat` or run from the project root:
```powershell
.\start.bat
```
What `start.bat` does:
1. Checks if **Ollama** is reachable on `http://localhost:11434`; if not, starts `ollama.exe serve` in the background.
2. Launches **ai-visualizer** (`cd ai-visualizer && run.bat`) in a separate window, opening the face UI in your browser at `http://127.0.0.1:8790/faces/board/`.
3. Runs `uv sync --inexact` in `backtalk/` and starts `uv run python -m backtalk.main` in the current window.

### Option B: Voice Only (No Face Window)
```powershell
.\start.bat voice
```

### Option C: Face / Studio Only (For Editing Memory or Settings)
```powershell
cd ai-visualizer
.\run.bat
```

### Localhost URLs
- **Face Gallery**: [http://127.0.0.1:8790/](http://127.0.0.1:8790/)
- **Active Face (Board)**: [http://127.0.0.1:8790/faces/board/](http://127.0.0.1:8790/faces/board/) (other skins: `neural`, `radial`, `rain`)
- **June Studio & Control Center**: [http://127.0.0.1:8790/dashboard](http://127.0.0.1:8790/dashboard)

---

## 4. Once You Start: How Every Step Works

1. **Startup & Greeting**:
   - `backtalk` loads `backtalk/backtalk.json`, reads `AGENTS.md`, `memory/MEMORY.md`, and all `memory/notes/*.md` into the system prompt, warms up Whisper + Kokoro, and speaks the configured greeting (`"Hello, I'm June. Hold the home key and talk to me."`).
   - State is set to `idle` on the visualizer face.
2. **Listening**:
   - **In Push-to-Talk (`ptt`) mode**: The mic stays closed until you hold down the **Home** key. Releasing the key sends the recorded audio to Whisper.
   - **In Hands-Free (`open`) mode**: `Ears.listen_once()` continuously monitors the mic using WebRTC VAD (`aggressiveness=3`). ~180 ms of speech opens an utterance; ~540 ms of silence closes it.
   - **Echo & Self-Talk Protection**: While June is thinking or speaking (`mouth.speaking` or active reply task), the open mic is gated off and clears any partial buffer, followed by a ~540 ms post-speech cooldown so speaker reverb doesn't trigger a feedback loop. Punctuation-only Whisper hallucinations (like `.` or `...`) are also filtered out.
3. **Thinking & Streaming**:
   - Before each turn, `WarmBrain` checks if `backtalk/backtalk.json` was modified on disk (for example, via June Studio). If changed, it automatically reloads the active provider, API key, model, and system prompt without requiring a restart.
   - Your transcript is sent to the active LLM (`deepseek` or `ollama`), and the state switches to `thinking`.
4. **Speaking**:
   - As tokens stream back, `WarmBrain.ask_stream()` splits complete sentences on `.`, `!`, `?` and hands each sentence immediately to Kokoro TTS (`mouth.say()`).
   - State switches to `speaking` and `.voice_waveform` updates in real time so the visualizer face animates in sync with June's voice.

---

## 5. Push-to-Talk Key (`left_ctrl`)

- **Default Key**: `left_ctrl` (configured via `"ptt_key": "left_ctrl"` in `backtalk/backtalk.json`).
- **In `ptt` mode**: Hold **Left Ctrl** while speaking, then release to send. Taps shorter than `0.25s` are ignored.
- **In `open` (hands-free) mode**: The **Left Ctrl** key still works! Pressing it **interrupts** June mid-reply immediately and lets you speak over room noise with guaranteed priority.
- **To change the key**: Edit `"ptt_key"` in `backtalk/backtalk.json` (for example `"home"`, `"left_shift"`, `"f9"`, `"right_ctrl"`, `"scroll_lock"`) and restart `backtalk`.

---

## 6. Voice Commands & Exact Responses

Voice commands must be spoken **alone as a single phrase** (case-insensitive, punctuation ignored) so normal conversation never triggers them accidentally.

| Category | Exact Spoken Phrases | What It Does | How June Responds |
|---|---|---|---|
| **Hang up / Quit** | `"goodbye June"`, `"good bye June"`, `"end voice mode"`, `"hang up June"`, `"hang up"` | Speaks the sign-off line and closes the voice session. | `"Voice line closing. I'll be here when you need me."` |
| **Clear session** | `"clear the session"`, `"clear the context"`, `"clear context"`, `"fresh slate"`, `"slash clear"` | Wipes conversation history in memory. | `"Cleared. Fresh slate."` |
| **Compact session** | `"compact the session"`, `"compact the context"`, `"compact context"`, `"slash compact"` | Summarizes history into a compact message. | `"Compacting. One moment."` → `"Compacted. Same conversation, smaller footprint."` |
| **Deep model** | `"switch to the deep model"`, `"use the deep model"`, `"slash model deep"` | Switches to `deep_model` for the current session. | `"Switching to the deep model. Heads up, replies get slower. Say back to the fast model when you're done."` → `"Deep model online, for this session only."` |
| **Fast model** | `"switch to the fast model"`, `"use the fast model"`, `"back to the fast model"`, `"slash model fast"` | Returns to the default `model`. | `"Back on the fast model."` |
| **Usage report** | `"usage report"`, `"slash usage"` | Reports session turn count and token usage. | Speaks the session turns and token counts. |
| **Hands-free mic** | `"go hands free"`, `"hands free mode"`, `"hands free listening"`, `"open mic"`, `"open the mic"` | Switches to `open` mic mode and saves it to `backtalk.json`. | `"Hands-free listening on. I'm always listening now..."` (or `"Already in hands-free listening."`) |
| **Push-to-talk mic** | `"push to talk"`, `"push to talk mode"`, `"back to push to talk"`, `"back to the button"` | Switches to `ptt` mode and saves it to `backtalk.json`. | `"Push to talk. Hold the home key and talk; the mic stays closed otherwise."` (or `"Already on push to talk."`) |
| **Set effort** | `"set effort to low"`, `"effort medium"`, `"slash effort high"` (`low`, `medium`, `high`, `xhigh`, `max`) | Notes reasoning effort level and saves to `backtalk.json`. | `"Effort set to <level>, and saved as your default."` |
| **Auto-approve** | `"stop asking for permission"`, `"turn off permissions"`, `"auto approve"` (then say `"confirm"`) | Saves `"permission_mode": "bypassPermissions"`. | Prompts `"Say confirm to switch."` → `"Auto-approve on, and saved as your default."` |
| **Ask permission** | `"start asking again"`, `"ask before acting"`, `"ask for permission again"` | Re-enables permission prompts. | Confirms permission prompts are back on. |

---

## 7. Other Ways to Execute the Same Actions

You don't have to use voice for everything — here are the alternative ways:

1. **June Studio Web Dashboard** ([http://127.0.0.1:8790/dashboard](http://127.0.0.1:8790/dashboard)):
   - **Memory Tab**: View and edit `memory/MEMORY.md` and `memory/notes/*.md` with live Markdown preview.
   - **LLM Providers Tab**: Switch between **Ollama (Local)** and **DeepSeek**, update API keys, `model`, `deep_model`, and `base_url`, and click **Apply & Save Providers** (takes effect on the next voice turn automatically).
   - **Faces Tab**: Preview and switch between `board`, `neural`, `radial`, and `rain` skins.
2. **Typed Console Input** (in the `backtalk` terminal window):
   - You can type messages or slash commands directly into the `backtalk` terminal instead of speaking:
     - `/clear` — clear conversation history
     - `/compact` — summarize conversation history
     - `/model <model_name>` — switch to a specific model
     - `/provider ollama` or `/provider deepseek` — switch LLM provider live
     - `/reload_memory` — reload `AGENTS.md` and `memory/` files into the current session
     - `/effort <level>` — note effort level
3. **Editing `backtalk/backtalk.json` Directly**:
   - Any change to `active_provider`, `providers`, `model`, `deep_model`, or `agent_dir` in `backtalk/backtalk.json` is hot-reloaded by `WarmBrain` on the next turn.
   - Audio/key settings (`ptt_key`, `voice`, `stt_model`, `mic_device`) require restarting `backtalk`.

---

## 8. Configuration & Troubleshooting

- **Active Config**: `backtalk/backtalk.json`
- **Logs**: `backtalk/logs/backtalk.log`
- **Persistent Memory**:
  - Core memory: `memory/MEMORY.md`
  - Topic notes: `memory/notes/*.md` (e.g., `user_preferences.md`, `weguide.md`)
- **Common Checks**:
  - **Voice doesn't respond**: Make sure you are holding `Home` in `ptt` mode, or check `backtalk/logs/backtalk.log` for microphone/API errors.
  - **Ollama errors**: Ensure Ollama is running (`http://localhost:11434`) and the configured model (`june-fast` / `qwen3.5:4b`) is pulled/created (`ollama list`; to recreate `june-fast`, run `ollama create june-fast -f models/Modelfile.june-fast`).
  - **DeepSeek errors**: Check your `api_key` and model name (`deepseek-flash`) in `backtalk/backtalk.json` or June Studio.
  - **Detailed Troubleshooting**: See `backtalk/TROUBLESHOOTING.md`.

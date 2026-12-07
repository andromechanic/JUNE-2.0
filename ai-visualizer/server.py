#!/usr/bin/env python3
# ai-visualizer: give your AI agent a face.
# Copyright (C) 2026 Akhil
#
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published
# by the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
#
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
# GNU Affero General Public License for more details.
#
# You should have received a copy of the GNU Affero General Public License
# along with this program. If not, see <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
"""ai-visualizer server. Python standard library only, nothing to install.

Serves the face gallery at http://127.0.0.1:8790/ and exposes:

  /state   polled by the faces (~8x/sec):
           {"state":  "idle|listening|thinking|speaking",
            "level":  0.0-1.0,       voice loudness while speaking
            "samples": [64 floats],  raw waveform snapshot (0s when quiet)
            "alert":  bool,          optional attention signal
            "loading": bool}         true while the voice line plays its
                                     own thinking sound (we stay quiet)
  /config  the merged ai-visualizer.json plus the list of installed
           faces, discovered by scanning the faces/ folder. Drop a new
           folder with an index.html into faces/ and it appears in the
           gallery. That is the whole plugin system.

READ-ONLY on the signal bus. The bus is three tiny files written by a
voice line (backtalk writes them natively, github.com/jaredrhod/backtalk):

  .voice_state        idle | listening | thinking | speaking
  .voice_waveform     JSON {ts, samples: [64 floats]} while audio plays
  .voice_loading_pid  exists while the voice line plays a thinking sound
  .voice_alert        optional: non-empty file = attention needed

Where the bus lives comes from "bus_dir" in ai-visualizer.json (default:
this folder). Point it at your backtalk folder, or point backtalk's
"signals_dir" here. Either direction works.

Run:
  python3 server.py             the real bus
  python3 server.py --mock speaking
                                no voice line needed: /state synthesizes
                                the chosen state (idle|listening|thinking
                                |speaking) so you can see a face perform
  python3 server.py --no-open   do not auto-open the browser
Ctrl-C stops.
"""
import json
import math
import mimetypes
import sys
import threading
import time
import webbrowser
import urllib.request
import urllib.error
import errno
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT_ROOT = HERE.parent
BACKTALK_JSON = PROJECT_ROOT / "backtalk" / "backtalk.json"
MEMORY_DIR = PROJECT_ROOT / "memory"
STATES = {"idle", "listening", "thinking", "speaking"}
WAVEFORM_STALE_S = 0.6

DEFAULTS = {
    "name": "JUNE",         # shown on the chip / headers, yours to change
    "badge": "",            # optional handle shown in some faces' chrome
    "face": "board",        # the default face the root URL opens
    "port": 8790,
    "bus_dir": "",          # where the .voice_* files live ("" = here)
    "thinking_sound": True, # play assets/thinking.wav while thinking
}


def load_config():
    cfg = dict(DEFAULTS)
    try:
        user = json.loads((HERE / "ai-visualizer.json").read_text())
        for k, v in user.items():
            cfg[k] = v
    except FileNotFoundError:
        pass
    except ValueError as e:
        print(f"[config] ai-visualizer.json is not valid JSON ({e}), "
              f"using defaults")
    return cfg


CFG = load_config()
BUS = Path(CFG["bus_dir"]).expanduser() if CFG.get("bus_dir") else HERE

MOCK = None
NO_OPEN = "--no-open" in sys.argv
if "--mock" in sys.argv:
    i = sys.argv.index("--mock")
    MOCK = sys.argv[i + 1] if len(sys.argv) > i + 1 else "speaking"
    if MOCK not in STATES:
        MOCK = "speaking"
PORT = int(CFG.get("port", 8790))
if "--port" in sys.argv:
    i = sys.argv.index("--port")
    PORT = int(sys.argv[i + 1])


def list_faces():
    faces = []
    fdir = HERE / "faces"
    if fdir.is_dir():
        for p in sorted(fdir.iterdir()):
            if p.is_dir() and (p / "index.html").exists():
                meta = {"id": p.name, "title": p.name.title(), "tagline": ""}
                try:
                    meta.update(json.loads((p / "face.json").read_text()))
                except (OSError, ValueError):
                    pass
                meta["id"] = p.name
                faces.append(meta)
    return faces


def mock_bus():
    t = time.time()
    level = 0.0
    samples = [0.0] * 64
    if MOCK == "speaking":
        level = abs(math.sin(t * 6.0)) * 0.85
        samples = [
            (math.sin(i * 0.55 + t * 9.0) * 0.6
             + math.sin(i * 1.7 - t * 13.0) * 0.4)
            * 9000.0 * (0.35 + 0.65 * abs(math.sin(t * 2.6)))
            for i in range(64)
        ]
    return {"state": MOCK, "level": level, "samples": samples,
            "alert": False, "loading": MOCK == "thinking",
            # Faked so the usage readout can be looked at without
            # spending a real session to make it appear.
            "rate_limits": {
                "five_hour": {"utilization": 0.34, "resets_at": t + 9200},
                "seven_day": {"utilization": 0.61, "resets_at": t + 288000},
            }}


def read_bus():
    if MOCK:
        return mock_bus()
    try:
        state = (BUS / ".voice_state").read_text().strip().lower()
        if state not in STATES:
            state = "idle"
    except OSError:
        state = "idle"
    level = 0.0
    samples = [0.0] * 64
    try:
        payload = json.loads((BUS / ".voice_waveform").read_text())
        age = time.time() - float(payload.get("ts", 0))
        raw = payload.get("samples") or []
        if raw and age < WAVEFORM_STALE_S:
            # A fresh waveform IS speech, whatever the state file says.
            state = "speaking"
            samples = [float(s) for s in raw[:64]]
            mean = sum(abs(s) for s in samples) / len(samples)
            level = min(1.0, mean / 3000.0)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    try:
        alert = (BUS / ".voice_alert").stat().st_size > 0
    except OSError:
        alert = False
    loading = (BUS / ".voice_loading_pid").exists()
    # Absent unless the voice line was told to publish it, which is the
    # normal case: it is the account holder's own spend and it stays off
    # until asked for. An empty dict simply means no readout.
    rate_limits = {}
    try:
        rate_limits = json.loads((BUS / ".voice_rate_limits").read_text())
    except (OSError, ValueError):
        pass
    return {"state": state, "level": level, "samples": samples,
            "alert": alert, "loading": loading, "rate_limits": rate_limits}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0]
        try:
            if path in ("/dashboard", "/studio"):
                target = HERE / "dashboard.html"
                if target.is_file():
                    self._send(target.read_bytes(), "text/html; charset=utf-8")
                else:
                    self._send(b"dashboard not found", "text/plain", 404)
            elif path == "/state":
                self._send(json.dumps(read_bus()).encode(),
                           "application/json")
            elif path == "/config":
                out = {"name": CFG["name"], "badge": CFG["badge"],
                       "face": CFG["face"],
                       "thinking_sound": bool(CFG["thinking_sound"]),
                       "faces": list_faces()}
                self._send(json.dumps(out).encode(), "application/json")
            elif path == "/api/settings":
                settings = {}
                if BACKTALK_JSON.is_file():
                    try:
                        settings = json.loads(BACKTALK_JSON.read_text(encoding="utf-8"))
                    except Exception as e:
                        settings = {"error": str(e)}
                self._send(json.dumps(settings).encode(), "application/json")
            elif path == "/api/memory":
                MEMORY_DIR.mkdir(parents=True, exist_ok=True)
                (MEMORY_DIR / "notes").mkdir(parents=True, exist_ok=True)
                files = []
                # Core memory
                core = MEMORY_DIR / "MEMORY.md"
                if core.is_file():
                    try:
                        files.append({
                            "name": "MEMORY.md",
                            "path": "MEMORY.md",
                            "type": "core",
                            "content": core.read_text(encoding="utf-8")
                        })
                    except Exception as e:
                        files.append({"name": "MEMORY.md", "path": "MEMORY.md", "type": "core", "content": f"Error: {e}"})
                else:
                    files.append({"name": "MEMORY.md", "path": "MEMORY.md", "type": "core", "content": ""})

                # Topic notes
                notes_dir = MEMORY_DIR / "notes"
                if notes_dir.is_dir():
                    for note in sorted(notes_dir.glob("*.md")):
                        try:
                            files.append({
                                "name": note.name,
                                "path": f"notes/{note.name}",
                                "type": "note",
                                "content": note.read_text(encoding="utf-8")
                            })
                        except Exception as e:
                            files.append({"name": note.name, "path": f"notes/{note.name}", "type": "note", "content": f"Error: {e}"})

                out = {"files": files, "active_file": "MEMORY.md"}
                self._send(json.dumps(out).encode(), "application/json")
            else:
                self._static(path)
        except ConnectionError:
            pass
        except Exception as e:
            body = json.dumps({"error": str(e)}).encode()
            try:
                self._send(body, "application/json", 500)
            except ConnectionError:
                pass

    def do_POST(self):
        path = self.path.split("?")[0]
        try:
            content_len = int(self.headers.get("Content-Length", 0))
            raw_body = self.rfile.read(content_len) if content_len > 0 else b"{}"
            payload = json.loads(raw_body.decode("utf-8") or "{}")

            if path == "/api/settings":
                if not BACKTALK_JSON.is_file():
                    curr = {}
                else:
                    try:
                        curr = json.loads(BACKTALK_JSON.read_text(encoding="utf-8"))
                    except Exception:
                        curr = {}

                # Update settings
                if "active_provider" in payload:
                    curr["active_provider"] = payload["active_provider"]
                if "providers" in payload:
                    curr["providers"] = payload["providers"]
                    # Also sync active model into root convenience keys
                    active_p = payload.get("providers", {}).get(curr.get("active_provider", "ollama"), {})
                    if active_p.get("model"):
                        curr["model"] = active_p["model"]
                    if active_p.get("deep_model"):
                        curr["deep_model"] = active_p["deep_model"]

                BACKTALK_JSON.write_text(json.dumps(curr, indent=2) + "\n", encoding="utf-8")
                self._send(json.dumps({"ok": True, "settings": curr}).encode(), "application/json")

            elif path == "/api/memory":
                MEMORY_DIR.mkdir(parents=True, exist_ok=True)
                file_rel = payload.get("file", "MEMORY.md").lstrip("/\\")
                content = payload.get("content", "")

                target = (MEMORY_DIR / file_rel).resolve()
                if MEMORY_DIR not in target.parents and target != MEMORY_DIR:
                    self._send(json.dumps({"ok": False, "error": "Invalid file path"}).encode(), "application/json", 400)
                    return

                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                self._send(json.dumps({"ok": True, "file": file_rel}).encode(), "application/json")

            elif path == "/api/test-connection":
                base_url = str(payload.get("base_url") or "").rstrip("/")
                api_key = str(payload.get("api_key") or "").strip()
                model = str(payload.get("model") or "").strip()

                if not base_url:
                    self._send(json.dumps({"ok": False, "error": "Missing Base URL"}).encode(), "application/json")
                    return

                req_body = json.dumps({
                    "model": model,
                    "messages": [{"role": "user", "content": "hi"}],
                    "max_tokens": 1
                }).encode("utf-8")

                req = urllib.request.Request(
                    f"{base_url}/chat/completions",
                    data=req_body,
                    headers={
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {api_key or 'none'}"
                    }
                )

                try:
                    with urllib.request.urlopen(req, timeout=8) as resp:
                        self._send(json.dumps({"ok": True, "status": resp.status}).encode(), "application/json")
                except urllib.error.HTTPError as e:
                    err_msg = e.read().decode("utf-8", errors="ignore")
                    self._send(json.dumps({"ok": False, "error": f"HTTP {e.code}: {err_msg[:120]}"}).encode(), "application/json")
                except urllib.error.URLError as e:
                    self._send(json.dumps({"ok": False, "error": f"Unreachable: {e.reason}"}).encode(), "application/json")
                except Exception as e:
                    self._send(json.dumps({"ok": False, "error": str(e)}).encode(), "application/json")
            else:
                self._send(json.dumps({"error": "not found"}).encode(), "application/json", 404)
        except Exception as e:
            self._send(json.dumps({"ok": False, "error": str(e)}).encode(), "application/json", 500)

    def _static(self, path):
        if path == "/":
            path = "/index.html"
        target = (HERE / path.lstrip("/")).resolve()
        if target != HERE and HERE not in target.parents:
            self._send(b"not found", "text/plain", 404)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            self._send(b"not found", "text/plain", 404)
            return
        ctype = mimetypes.guess_type(str(target))[0] or \
            "application/octet-stream"
        self._send(target.read_bytes(), ctype)

    def _send(self, body, ctype, code=200):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    mode = f"MOCK={MOCK}" if MOCK else f"bus: {BUS}"
    root = f"http://127.0.0.1:{PORT}/"
    # The browser opens on the configured face; the gallery stays at "/" for switching.
    face = CFG.get("face", "")
    url = f"{root}faces/{face}/" if face and (HERE / "faces" / face / "index.html").exists() else root
    # ALREADY RUNNING IS NOT AN ERROR, and treating it as one was the whole
    # bug. Closing the browser tab does not stop this server; it keeps going
    # headless. Relaunching then failed to bind, died before the line that
    # opens the browser, and took the traceback with it when the launcher
    # window closed. The end-user symptom was "I can hear my agent but the
    # face never shows up", with the face running perfectly the entire time.
    try:
        srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as e:
        if e.errno not in (errno.EADDRINUSE, errno.EACCES):
            raise
        # Something holds the port. Ask it whether it is us before claiming
        # anything: a stranger on this port is a different problem and
        # deserves a different sentence.
        mine = False
        try:
            with urllib.request.urlopen(root + "state", timeout=2) as r:
                mine = r.status == 200
        except Exception:
            mine = False
        if mine:
            print(f"already running at {root}  opening it instead", flush=True)
            if not NO_OPEN:
                webbrowser.open(url)
            sys.exit(0)
        print(f"port {PORT} is taken by something that is not this server.",
              flush=True)
        print("Close whatever is using it, or set a different \"port\" in "
              "ai-visualizer.json.", flush=True)
        sys.exit(1)
    srv.allow_reuse_address = True
    print(f"ai-visualizer on {root}  opening {url}  ({mode})  Ctrl-C stops", flush=True)
    if not NO_OPEN:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass

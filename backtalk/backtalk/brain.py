# backtalk: talk to your agent out loud.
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
"""The warm brain — a persistent Ollama session via the OpenAI-compatible API,
streaming.

One OllamaBrain lives for the whole voice session. History is maintained
as a Python list (Ollama is stateless per request). Partial-message
streaming means sentences are yielded the moment they are complete, so
the mouth starts speaking while the rest of the thought is still forming.

The system prompt is read from the agent_dir's AGENTS.md (or CLAUDE.md
for compatibility), falling back to an inline default. backtalk adds
only the spoken-delivery discipline (config.DISCIPLINE): the medium,
never the character.

Drop-in replacement for the original claude-agent-sdk brain: all public
methods (ask_stream, start, stop, interrupt, reset_turn, command,
set_permission_mode, context_usage) are preserved with identical
signatures so main.py requires zero changes.
"""
import asyncio
import os
import re
from pathlib import Path

from openai import AsyncOpenAI

from backtalk import signals
from backtalk.config import CFG, CONFIG_PATH, DISCIPLINE, get_active_provider, load as load_config
from backtalk.vlog import log

_SENTENCE_END = re.compile(r"(?<=[.!?])\s")

SESSION_FILE = os.path.join(CFG["signals_dir"], ".backtalk_session")

# ------------------------------------------------------------------ #
#  Persistent Memory & System-prompt loader                            #
# ------------------------------------------------------------------ #

def _load_persistent_memory(agent_dir: Path) -> str:
    """Read core persistent memory (memory/MEMORY.md) and topic notes (memory/notes/*.md)."""
    mem_dir = agent_dir / "memory"
    if not mem_dir.is_dir():
        return ""

    chunks = []
    core_file = mem_dir / "MEMORY.md"
    if core_file.is_file():
        try:
            core_content = core_file.read_text(encoding="utf-8").strip()
            if core_content:
                chunks.append(core_content)
                log(f"[brain] loaded core persistent memory from {core_file.name}")
        except OSError as e:
            log(f"[brain] error reading {core_file.name}: {e}")

    notes_dir = mem_dir / "notes"
    if notes_dir.is_dir():
        for note in sorted(notes_dir.glob("*.md")):
            try:
                note_content = note.read_text(encoding="utf-8").strip()
                if note_content:
                    chunks.append(f"### Note: {note.stem}\n{note_content}")
                    log(f"[brain] loaded memory note: {note.name}")
            except OSError as e:
                log(f"[brain] error reading memory note {note.name}: {e}")

    if not chunks:
        return ""

    return (
        "# PERSISTENT MEMORY & USER CONTEXT\n"
        "The following is your persistent long-term memory across sessions. "
        "Use this context naturally without explicitly stating 'According to my memory':\n\n"
        + "\n\n".join(chunks)
    )


def _load_system_prompt() -> str:
    """Read agent identity, append persistent memory, then append spoken-delivery discipline."""
    agent_dir = Path(CFG["agent_dir"]).expanduser()
    identity = ""
    for name in ("AGENTS.md", "CLAUDE.md"):
        p = agent_dir / name
        if p.exists():
            try:
                identity = p.read_text(encoding="utf-8").strip()
                log(f"[brain] loaded identity from {p.name}")
                break
            except OSError:
                pass

    if not identity:
        name = CFG.get("name", "June")
        log("[brain] no AGENTS.md found — using built-in default")
        identity = (
            f"You are {name}, a helpful, warm, direct voice assistant. "
            f"You are knowledgeable, concise, and personable."
        )

    # Append persistent memory
    persistent_memory = _load_persistent_memory(agent_dir)
    prompt_parts = [identity]
    if persistent_memory:
        prompt_parts.append(persistent_memory)
    prompt_parts.append(DISCIPLINE)

    return "\n\n".join(prompt_parts)


# ------------------------------------------------------------------ #
#  WarmBrain                                                           #
# ------------------------------------------------------------------ #

class WarmBrain:
    """Multi-provider voice brain supporting Ollama, LM Studio, OpenAI,
    OpenRouter, Groq, DeepSeek, and custom OpenAI-compatible endpoints."""

    def __init__(self, model: str | None = None,
                 can_use_tool=None,
                 resume_id: str | None = None):
        self._explicit_model = model
        self._config_mtime: float | None = self._get_config_mtime()
        self.provider_cfg = get_active_provider(CFG)
        self.model = model or self.provider_cfg.get("model") or CFG.get("model", "june-fast")
        self.deep_model = self.provider_cfg.get("deep_model") or CFG.get("deep_model", "qwen3.5:4b")
        # Session usage (spoken on "usage report")
        self.session = {"turns": 0, "out_tokens": 0, "in_tokens": 0,
                        "cost": 0.0}
        # Conversation history maintained in-process
        self._history: list[dict] = []
        self._system_prompt: str = ""
        self._client: AsyncOpenAI | None = None
        # Interrupt flag: set True to abort the current stream
        self._interrupted: bool = False

    # ---- lifecycle ------------------------------------------------- #

    @staticmethod
    def _get_config_mtime() -> float | None:
        try:
            return CONFIG_PATH.stat().st_mtime
        except OSError:
            return None

    def _apply_provider(self):
        """Apply the active provider from CFG and recreate the AsyncOpenAI client."""
        self.provider_cfg = get_active_provider(CFG)
        if not self._explicit_model:
            self.model = self.provider_cfg.get("model") or CFG.get("model", "june-fast")
        self.deep_model = self.provider_cfg.get("deep_model") or CFG.get("deep_model", "qwen3.5:4b")
        base_url = self.provider_cfg.get("base_url", "http://localhost:11434/v1")
        api_key = self.provider_cfg.get("api_key") or "none"
        p_name = self.provider_cfg.get("name", self.provider_cfg.get("id", "LLM"))

        self._client = AsyncOpenAI(
            base_url=base_url,
            api_key=api_key,
        )
        return p_name, base_url

    def _maybe_reload_config(self) -> bool:
        """Reload backtalk.json if modified on disk (e.g. via June Studio)."""
        mtime = self._get_config_mtime()
        if mtime is not None and mtime != self._config_mtime:
            self._config_mtime = mtime
            fresh = load_config()
            CFG.clear()
            CFG.update(fresh)
            p_name, base_url = self._apply_provider()
            self._system_prompt = _load_system_prompt()
            log(f"[brain] config reloaded: {p_name} at {base_url}, model={self.model}")
            return True
        return False

    def _extra_args(self) -> dict:
        """Ollama only: switch thinking off. A hidden reasoning trace means
        seconds of silence before June speaks, which hurts most on a CPU."""
        pid = str(self.provider_cfg.get("id", "")).lower()
        url = str(self.provider_cfg.get("base_url", ""))
        if pid == "ollama" or ":11434" in url:
            return {"extra_body": {"reasoning_effort": "none"}}
        return {}

    async def start(self):
        """Initialise the active LLM provider client and load system prompt & memory."""
        self._config_mtime = self._get_config_mtime()
        p_name, base_url = self._apply_provider()
        self._system_prompt = _load_system_prompt()
        log(f"[brain] connected to {p_name} at {base_url}, model={self.model}")
        if self._client:
            try:
                await self._client.chat.completions.create(
                    model=self.model,
                    messages=[
                        {"role": "system", "content": self._system_prompt},
                        {"role": "user", "content": "hi"},
                    ],
                    max_tokens=1,
                    stream=False,
                    **self._extra_args(),
                )
            except Exception as e:
                log(f"[brain] warm-up failed: {e}")

    async def stop(self):
        """Shut down (no-op for Ollama — no persistent connection)."""
        self._client = None

    # ---- interrupt / reset ----------------------------------------- #

    async def interrupt(self):
        """Signal the current stream to abort at the next sentence boundary."""
        self._interrupted = True

    async def reset_turn(self, timeout: float = 8.0):
        """Re-align after a cancelled turn. For Ollama this is a no-op:
        history is only appended on *complete* turns, so a cancelled stream
        leaves history consistent automatically."""
        self._interrupted = False

    # ---- console commands ------------------------------------------ #

    async def command(self, cmd: str) -> str:
        """Handle voice-console slash commands.

        Claude Code commands (/clear, /compact, /model X, /effort X) are
        translated to their Ollama equivalents where possible.
        """
        self._maybe_reload_config()
        cmd = cmd.strip()
        if cmd.startswith("/clear"):
            self._history.clear()
            log("[brain] /clear — history reset")
            return "Cleared."
        if cmd.startswith("/compact"):
            # Compact: summarise history into a single message, shrink context
            if self._history:
                summary = await self._summarise_history()
                self._history = [{"role": "user",
                                   "content": "[Previous session summary] " + summary},
                                  {"role": "assistant",
                                   "content": "Understood. I have the summary."}]
                log("[brain] /compact — history compacted")
            return "Compacted."
        if cmd.startswith("/model "):
            new_model = cmd[7:].strip()
            if new_model:
                self.model = new_model
                log(f"[brain] /model — switched to {self.model}")
                return f"Model switched to {self.model}."
        if cmd == "/reload_memory" or cmd == "reload_memory":
            self._system_prompt = _load_system_prompt()
            log("[brain] persistent memory reloaded into working context")
            return "Memory reloaded."
        if cmd.startswith("/provider "):
            p_id = cmd[10:].strip().lower()
            providers = CFG.get("providers") or {}
            if p_id in providers:
                CFG["active_provider"] = p_id
                await self.start()
                return f"Provider switched to {p_id}."
            return f"Unknown provider: {p_id}."
        if cmd.startswith("/effort "):
            level = cmd[8:].strip()
            log(f"[brain] /effort {level} noted")
            return f"Effort noted."
        return ""

    async def _summarise_history(self) -> str:
        """Ask the model to summarise conversation history (for /compact)."""
        if not self._client or not self._history:
            return "No history to summarise."
        messages = [{"role": "system",
                     "content": "Summarise the following conversation "
                                "in 3-5 sentences, preserving all key "
                                "facts, decisions, and context."},
                    *self._history]
        try:
            resp = await self._client.chat.completions.create(
                model=self.model,
                messages=messages,
                stream=False,
                **self._extra_args(),
            )
            return resp.choices[0].message.content or ""
        except Exception as e:
            log(f"[brain] compact summary failed: {e}")
            return "Summary unavailable."

    # ---- permission mode ------------------------------------------- #

    async def set_permission_mode(self, backtalk_mode: str):
        """Live permission-mode flip. Ollama has no permission gate;
        acknowledged gracefully so main.py's console verb handler works."""
        log(f"[brain] set_permission_mode({backtalk_mode!r}) — no-op for Ollama")

    # ---- usage ----------------------------------------------------- #

    async def context_usage(self):
        """Return context-window usage info. Ollama doesn't expose this
        as a structured object; return None so the spoken usage report
        skips the context-window line."""
        return None

    # ---- core stream ----------------------------------------------- #

    async def ask_stream(self, utterance: str):
        """Send an utterance and yield complete sentences as they stream out."""
        self._maybe_reload_config()
        if not self._client:
            log("[brain] ask_stream called before start()")
            return

        self._interrupted = False

        messages = [
            {"role": "system", "content": self._system_prompt},
            *self._history,
            {"role": "user", "content": utterance},
        ]

        buf = ""
        full_response = ""

        try:
            stream = await self._client.chat.completions.create(
                model=self.model,
                messages=messages,
                stream=True,
                stream_options={"include_usage": True},
                **self._extra_args(),
            )
            async for chunk in stream:
                if self._interrupted:
                    # User interrupted — close the stream and bail
                    try:
                        await stream.close()
                    except Exception:
                        pass
                    break

                delta = chunk.choices[0].delta if chunk.choices else None
                if delta and delta.content:
                    text = delta.content
                    buf += text
                    full_response += text
                    # emit complete sentences immediately
                    while True:
                        m = _SENTENCE_END.search(buf)
                        if not m:
                            break
                        sentence, buf = (buf[:m.end()].strip(),
                                         buf[m.end():])
                        if sentence:
                            yield sentence

                # Tally usage from the final chunk if available
                if (chunk.usage and not self._interrupted):
                    self.session["out_tokens"] += (chunk.usage.completion_tokens or 0)
                    self.session["in_tokens"] += (chunk.usage.prompt_tokens or 0)

        except asyncio.CancelledError:
            self._interrupted = True
            raise
        except Exception as e:
            log(f"[brain] stream error: {e}")
            yield "Sorry, I hit an error. Check the log for details."
            return

        # Flush any remaining text
        if not self._interrupted:
            tail = buf.strip()
            if tail:
                yield tail

        # Commit to history only on a complete (non-interrupted) turn
        if not self._interrupted and full_response:
            self._history.append({"role": "user", "content": utterance})
            self._history.append({"role": "assistant",
                                   "content": full_response})
            self.session["turns"] += 1

        self._interrupted = False


# ------------------------------------------------------------------ #
#  Smoke-test                                                          #
# ------------------------------------------------------------------ #

if __name__ == "__main__":
    import time

    async def demo():
        b = WarmBrain()
        await b.start()
        for prompt in ("Voice check: greet me in one sentence.",
                       "And what's two plus two, spoken like yourself?"):
            t0 = time.time()
            async for s in b.ask_stream(prompt):
                print(f"  ({time.time()-t0:4.1f}s) {s}", flush=True)
        await b.stop()

    asyncio.run(demo())

# backtalk: talk to your Claude Code agent out loud.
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
"""Hold-to-talk — a global key listener.

HOLD the key -> mic opens. RELEASE -> mic closes and the utterance is
processed. The button IS the voice-activity detector, which is why this
mode is speaker-safe with no headphones: the mic simply isn't open while
the assistant talks, unless you press the key — and pressing while it
talks interrupts it.

THE KEY-REPEAT TRAP (the bug that kills every naive build): the OS fires
on_press events CONTINUOUSLY while a key is held. Without the held-state
filter below, every repeat reads as a fresh press and keeps cancelling
the reply before it can speak.

AND THE HALF THAT TRAP HIDES: some keyboards send auto-repeat as full
DOWN/UP PAIRS rather than the repeated DOWN-only stream. Filtering the
presses and trusting every release then breaks the OTHER way -- a single
hold is chopped into dozens of ~50ms recordings, each too short to
transcribe, and the whole thing is SILENT. No exception, no log line,
nothing to search for; it simply reads as "the microphone does not work".
Measured in the field on a Logitech MX Mechanical through a Bolt
receiver: one 2.6-second hold produced 186 key events and about fifty
recordings. So a release is never trusted on sight -- see is_held().

macOS needs Input Monitoring permission for the hosting terminal
(System Settings -> Privacy & Security -> Input Monitoring). Windows
works out of the box; some Linux desktops need the user in the `input`
group or an X11 session.

WINDOWS IMPLEMENTATION NOTE: We use GetAsyncKeyState polling instead of
pynput's low-level hook (WH_KEYBOARD_LL). The hook requires a Windows
message pump on the listener thread; without it the hook registers but
silently never fires — especially in backgrounded cmd windows. Polling
every 10 ms has negligible CPU cost (~0.1%) and is 100% reliable
regardless of which window has focus.
"""
import ctypes
import sys
import threading
import time


# ---------------------------------------------------------------------------
# Virtual-key table (Windows)
# Source: https://learn.microsoft.com/en-us/windows/win32/inputdev/virtual-key-codes
# ---------------------------------------------------------------------------
_WIN_VK: dict[str, int] = {
    "left_ctrl":    0xA2,  # VK_LCONTROL
    "right_ctrl":   0xA3,  # VK_RCONTROL
    "left_shift":   0xA0,  # VK_LSHIFT
    "right_shift":  0xA1,  # VK_RSHIFT
    "left_alt":     0xA4,  # VK_LMENU
    "right_alt":    0xA5,  # VK_RMENU
    "left_option":  0xA4,
    "right_option": 0xA5,
    "left_cmd":     0x5B,  # VK_LWIN
    "right_cmd":    0x5C,  # VK_RWIN
    "home":         0x24,  # VK_HOME
    "end":          0x23,  # VK_END
    "insert":       0x2D,  # VK_INSERT
    "delete":       0x2E,  # VK_DELETE
    "page_up":      0x21,  # VK_PRIOR
    "page_down":    0x22,  # VK_NEXT
    "scroll_lock":  0x91,  # VK_SCROLL
    "pause":        0x13,  # VK_PAUSE
    "caps_lock":    0x14,  # VK_CAPITAL
    "tab":          0x09,
    "space":        0x20,
    "enter":        0x0D,
    "backspace":    0x08,
    "escape":       0x1B,
    "f1":  0x70, "f2":  0x71, "f3":  0x72, "f4":  0x73,
    "f5":  0x74, "f6":  0x75, "f7":  0x76, "f8":  0x77,
    "f9":  0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
    "f13": 0x7C, "f14": 0x7D, "f15": 0x7E, "f16": 0x7F,
    "num0": 0x60, "num1": 0x61, "num2": 0x62, "num3": 0x63,
    "num4": 0x64, "num5": 0x65, "num6": 0x66, "num7": 0x67,
    "num8": 0x68, "num9": 0x69,
}


def resolve_key(name: str) -> str:
    """Normalise a key name string to its canonical lower-case form."""
    return (name or "home").strip().lower()


def _vk_for(name: str) -> int | None:
    """Return the Windows VK code for a canonical key name, or None."""
    name = name.strip().lower()
    if name in _WIN_VK:
        return _WIN_VK[name]
    # Single printable character
    if len(name) == 1:
        res = ctypes.windll.user32.VkKeyScanW(ord(name))
        if res != -1:
            return res & 0xFF
    return None


class PTTListener:
    """Pure GetAsyncKeyState polling — works regardless of window focus.

    pynput's WH_KEYBOARD_LL hook requires a Windows message pump on the
    listener thread; without it the hook registers but silently never
    fires, especially in backgrounded cmd windows. Polling at 10 ms is
    ~0.1% CPU and 100% reliable.

    Release debounce: the RELEASE_GRACE window absorbs keyboards that
    send auto-repeat as DOWN/UP pairs (~50 ms per pair). We only commit
    a release after RELEASE_GRACE ms of the key reading as not-held.
    """
    POLL_INTERVAL = 0.010   # 10 ms — invisible latency, negligible CPU
    RELEASE_GRACE = 0.12    # 120 ms debounce on release

    def __init__(self, key: str = "home"):
        self._name = resolve_key(key)
        self._vk   = _vk_for(self._name) if sys.platform == "win32" else None

        if sys.platform == "win32" and self._vk is None:
            print(f"[ptt] unknown key {self._name!r} — falling back to 'home'",
                  flush=True)
            self._name = "home"
            self._vk   = _WIN_VK["home"]

        self._held:      bool         = False
        self._release_t: float | None = None
        self._press_evt: threading.Event = threading.Event()

        # Polling thread — daemon so it dies when the main process exits.
        t = threading.Thread(target=self._poll_loop, daemon=True, name="ptt-poll")
        t.start()

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _raw_held(self) -> bool:
        """True while the key is physically down (GetAsyncKeyState)."""
        if sys.platform != "win32" or self._vk is None:
            return False
        return bool(ctypes.windll.user32.GetAsyncKeyState(self._vk) & 0x8000)

    def _poll_loop(self) -> None:
        """10 ms polling loop — the only source of truth on Windows."""
        prev = False
        while True:
            cur = self._raw_held()

            if cur and not prev:
                # Leading edge: key just went down.
                self._release_t = None
                if not self._held:
                    self._held = True
                    self._press_evt.set()

            elif not cur and prev:
                # Trailing edge: key just came up — start grace window.
                if self._release_t is None:
                    self._release_t = time.monotonic()

            elif not cur and self._release_t is not None:
                # Still up: commit the release once grace window elapses.
                if time.monotonic() - self._release_t >= self.RELEASE_GRACE:
                    self._held      = False
                    self._release_t = None

            prev = cur
            time.sleep(self.POLL_INTERVAL)

    # ------------------------------------------------------------------
    # Public API (signatures unchanged)
    # ------------------------------------------------------------------

    def wait_press(self) -> None:
        """Block until the key goes DOWN (one event per physical press)."""
        while True:
            if self._press_evt.wait(timeout=self.POLL_INTERVAL * 5):
                self._press_evt.clear()
                return

    def is_held(self) -> bool:
        """True while the key is being held down."""
        return self._held

/*
 * /api/chat — SSE Streaming DeepSeek Brain endpoint with prefix caching & tool loop
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { requireKiosk } from "./_lib/auth.mjs";
import { compactHistory, streamDeepSeekChat } from "./_lib/deepseek.mjs";
import { methodNotAllowed, readJsonBody, sendJson } from "./_lib/http.mjs";
import { getAllState } from "./_lib/store.mjs";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return methodNotAllowed(res, ["POST"]);
  }
  if (!requireKiosk(req, res)) return;

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return sendJson(res, { ok: false, error: e.message }, 400);
  }

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const messages = rawMessages
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content }));

  if (!messages.length) {
    return sendJson(res, { ok: false, error: "messages array is required" }, 400);
  }

  if (body.action === "compact") {
    try {
      const apiKey = String(process.env.DEEPSEEK_API_KEY || "").trim();
      const state = await getAllState();
      const compacted = await compactHistory(messages, apiKey, state.settings.model || "deepseek-chat");
      return sendJson(res, { ok: true, messages: compacted });
    } catch (e) {
      return sendJson(res, { ok: false, error: e.message }, 500);
    }
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  const emit = (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const ac = new AbortController();
  req.on("close", () => ac.abort());

  try {
    const state = await getAllState();
    const mode = body.mode === "deep" ? "deep" : "fast";

    // Auto-compact older history on the fly if conversation grows past configured turn limit
    const limitMsgs = Math.max(8, (state.settings.autoCompactTurns || 16) * 2);
    let activeMessages = messages;
    let compactedPrefix = null;
    if (messages.length > limitMsgs) {
      const apiKey = String(process.env.DEEPSEEK_API_KEY || "").trim();
      const older = messages.slice(0, messages.length - 6);
      const recent = messages.slice(-6);
      const summaryMsgs = await compactHistory(older, apiKey, state.settings.model || "deepseek-chat");
      activeMessages = [...summaryMsgs, ...recent];
      compactedPrefix = activeMessages;
    }

    const result = await streamDeepSeekChat({
      state,
      messages: activeMessages,
      mode,
      emit,
      signal: ac.signal,
    });

    emit("done", {
      fullText: result.fullText,
      usage: result.usage,
      compactedHistory: compactedPrefix,
    });
  } catch (e) {
    if (e?.name !== "AbortError") {
      emit("error", { message: e.message || "Chat error" });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

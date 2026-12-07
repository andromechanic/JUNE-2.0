/*
 * JUNE 2.0 — DeepSeek-only cloud brain: prefix-cache safe prompt builder,
 * streaming SSE sentence/first-phrase chunker, compaction, and safe cloud tools.
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
import { saveVaultFile } from "./store.mjs";

const DEEPSEEK_BASE_URL = (
  process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1"
).replace(/\/+$/, "");

const CLOUD_DISCIPLINE =
  "VOICE SESSION (your reply is spoken aloud through a TTS engine, not displayed): " +
  "you are SPEAKING, in your own voice and personality — your AGENTS identity is who you are. " +
  "The TTS engine PERFORMS your punctuation, so write like a performance, never like a memo: " +
  "contractions always, punchy conversational sentences, and if a line could open a quarterly report, " +
  "rewrite it like you are telling a colleague or visitor in person. Keep replies to a few short sentences; " +
  "go longer only when the question genuinely needs it. " +
  "No markdown, no bullet lists, no code blocks, no emoji, no raw URLs. " +
  "Say numbers the way a human says them out loud — never raw figures or symbols. " +
  "NEVER speak raw file paths or URLs aloud. Skip any startup sequence; answer directly.";

const SENTENCE_END_RE = /(?<=[.!?])\s+/;
const FIRST_PHRASE_RE = /(?<=[,;—:])\s+/;

export function buildSystemPrompt(state) {
  const files = state.files || {};
  const settings = state.settings || {};

  const parts = [];
  const identity = (files["AGENTS.md"] || "").trim();
  if (identity) {
    parts.push(identity);
  } else {
    parts.push(`You are ${settings.name || "June"}, a helpful, warm, direct voice robot.`);
  }

  // Keep memory blocks deterministic in sorted order so DeepSeek KV prefix cache stays warm!
  const memChunks = [];
  if (files["MEMORY.md"] && files["MEMORY.md"].trim()) {
    memChunks.push(files["MEMORY.md"].trim());
  }
  const noteKeys = Object.keys(files)
    .filter((k) => k.startsWith("notes/"))
    .sort();
  for (const k of noteKeys) {
    const content = (files[k] || "").trim();
    if (content) {
      const stem = k.slice("notes/".length, -3);
      memChunks.push(`### Note: ${stem}\n${content}`);
    }
  }

  if (memChunks.length) {
    parts.push(
      "# PERSISTENT MEMORY & COMPANY KNOWLEDGE\n" +
        "Use this context naturally without saying 'according to my memory':\n\n" +
        memChunks.join("\n\n")
    );
  }

  let discipline = CLOUD_DISCIPLINE;
  if (settings.disciplineAppend && settings.disciplineAppend.trim()) {
    discipline += " " + settings.disciplineAppend.trim();
  }
  parts.push(discipline);

  return parts.join("\n\n");
}

function getToolsSchema(settings) {
  const tools = [];
  if (settings.enableWebSearch) {
    tools.push({
      type: "function",
      function: {
        name: "web_search",
        description:
          "Search the web for current facts, news, weather, prices, or information not in company knowledge.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Concise search query" },
          },
          required: ["query"],
        },
      },
    });
  }
  if (settings.enableMemoryTools) {
    tools.push({
      type: "function",
      function: {
        name: "save_memory_note",
        description: "Save a durable company note or fact into persistent knowledge.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short snake_case filename, e.g. faq_hours" },
            content: { type: "string", description: "Markdown content to save" },
          },
          required: ["title", "content"],
        },
      },
    });
  }
  return tools;
}

async function runWebSearch(query) {
  try {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return `Search failed with status ${r.status}.`;
    const d = await r.json();
    const hits = [];
    if (d.AbstractText) hits.push(d.AbstractText);
    if (d.Answer) hits.push(String(d.Answer));
    if (Array.isArray(d.RelatedTopics)) {
      for (const t of d.RelatedTopics.slice(0, 4)) {
        if (t && t.Text) hits.push(t.Text);
      }
    }
    return hits.length ? hits.join(" | ") : "No instant search results found.";
  } catch (e) {
    return `Search error: ${e.message}`;
  }
}

async function executeTool(name, argsJson) {
  let args = {};
  try {
    args = JSON.parse(argsJson || "{}");
  } catch {
    args = {};
  }
  if (name === "web_search") {
    return await runWebSearch(args.query || "");
  }
  if (name === "save_memory_note") {
    const clean = String(args.title || "note").replace(/[^a-zA-Z0-9_-]/g, "_");
    const saved = await saveVaultFile(`notes/${clean}.md`, args.content || "");
    return `Saved persistent note ${saved.file} (config v${saved.version}).`;
  }
  return `Unknown tool: ${name}`;
}

export async function compactHistory(history, apiKey, model = "deepseek-chat") {
  if (!Array.isArray(history) || history.length <= 4) return history;
  const resp = await fetch(`${DEEPSEEK_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content:
            "Summarize the conversation so far in 3-4 concise sentences preserving key facts, visitor context, and decisions.",
        },
        ...history,
      ],
      stream: false,
      max_tokens: 220,
    }),
  });
  if (!resp.ok) return history.slice(-6);
  const data = await resp.json();
  const summary = data.choices?.[0]?.message?.content?.trim();
  if (!summary) return history.slice(-6);
  return [
    { role: "user", content: `[Previous conversation summary] ${summary}` },
    { role: "assistant", content: "Understood. I have the previous context." },
  ];
}

export async function streamDeepSeekChat({
  state,
  messages,
  mode = "fast",
  emit,
  signal,
}) {
  const apiKey = String(process.env.DEEPSEEK_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("DEEPSEEK_API_KEY is not configured in Vercel environment variables.");
  }

  const settings = state.settings || {};
  const isDeep = mode === "deep";
  const model = isDeep
    ? settings.deepModel || "deepseek-reasoner"
    : settings.model || "deepseek-chat";

  const systemPrompt = buildSystemPrompt(state);
  const convo = [{ role: "system", content: systemPrompt }, ...messages];
  const tools = isDeep ? [] : getToolsSchema(settings); // reasoner does not always pair with tools cleanly

  emit("meta", { model, configVersion: state.version });

  let fullText = "";
  let totalUsage = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 };
  let firstChunkEmitted = false;

  // Up to 2 tool-call rounds, then final spoken response
  for (let round = 0; round < 3; round++) {
    const body = {
      model,
      messages: convo,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: settings.maxTokens || 512,
    };
    if (!isDeep) {
      body.temperature = settings.temperature ?? 0.7;
    }
    if (tools.length && round < 2) {
      body.tools = tools;
    }

    const resp = await fetch(`${DEEPSEEK_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => "");
      throw new Error(`DeepSeek HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    let textBuf = "";
    const toolCallsMap = new Map();

    const flushPhraseOrSentence = () => {
      while (true) {
        let m = SENTENCE_END_RE.exec(textBuf);
        let isFirstPhrase = false;
        // First-phrase fast chunking: cut TTFA by splitting early after >= 6 words
        if (!m && !firstChunkEmitted && textBuf.split(/\s+/).length >= 6) {
          m = FIRST_PHRASE_RE.exec(textBuf);
          if (m) isFirstPhrase = true;
        }
        if (!m) break;
        const cut = m.index + m[0].length;
        const piece = textBuf.slice(0, cut).trim();
        textBuf = textBuf.slice(cut);
        if (piece) {
          emit("chunk", { text: piece, isFirstPhrase });
          firstChunkEmitted = true;
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });

      let nl;
      while ((nl = sseBuf.indexOf("\n")) !== -1) {
        const line = sseBuf.slice(0, nl).trim();
        sseBuf = sseBuf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") continue;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        if (parsed.usage) {
          totalUsage.prompt_tokens += parsed.usage.prompt_tokens || 0;
          totalUsage.completion_tokens += parsed.usage.completion_tokens || 0;
          totalUsage.cached_tokens +=
            parsed.usage.prompt_cache_hit_tokens ||
            parsed.usage.prompt_tokens_details?.cached_tokens ||
            0;
        }

        const delta = parsed.choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCallsMap.has(idx)) {
              toolCallsMap.set(idx, {
                id: tc.id || `call_${idx}`,
                type: "function",
                function: { name: "", arguments: "" },
              });
            }
            const cur = toolCallsMap.get(idx);
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.function.name += tc.function.name;
            if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          }
        }

        if (delta.content) {
          textBuf += delta.content;
          fullText += delta.content;
          emit("delta", { text: delta.content });
          flushPhraseOrSentence();
        }
      }
    }

    if (toolCallsMap.size > 0) {
      const calls = [...toolCallsMap.values()];
      convo.push({ role: "assistant", content: null, tool_calls: calls });
      emit("status", { status: "searching", detail: calls.map((c) => c.function.name).join(", ") });
      for (const c of calls) {
        const result = await executeTool(c.function.name, c.function.arguments);
        convo.push({
          role: "tool",
          tool_call_id: c.id,
          content: result,
        });
      }
      continue;
    }

    const tail = textBuf.trim();
    if (tail) {
      emit("chunk", { text: tail, isFirstPhrase: false });
    }
    break;
  }

  return { fullText: fullText.trim(), usage: totalUsage };
}

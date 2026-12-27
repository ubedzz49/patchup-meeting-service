import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// speech-to-text and the summary model, each a short chain tried in order: Cloudflare Workers AI
// first (keys shared with Unblur), then an optional local server for when the free daily
// allowance runs out. Which ones exist is config only.

export interface Segment {
  start: number; // seconds from the start of the audio
  text: string;
}
export interface SpeechToText {
  name: string;
  transcribe(audio: Uint8Array): Promise<Segment[]>;
}
export interface Summariser {
  name: string;
  chat(system: string, user: string): Promise<string>;
}

// Whisper gets one piece at a time; long audio is cut into 10-minute parts first (no re-encode)
const CHUNK_SECONDS = 600;
const SPLIT_ABOVE_BYTES = 4 * 1024 * 1024;
const run = promisify(execFile);

async function splitAudio(audio: Uint8Array): Promise<Uint8Array[]> {
  if (audio.byteLength <= SPLIT_ABOVE_BYTES) return [audio];
  const dir = await mkdtemp(path.join(tmpdir(), "patchup-ai-"));
  try {
    await writeFile(path.join(dir, "in.ogg"), audio);
    await run("ffmpeg", ["-loglevel", "error", "-i", path.join(dir, "in.ogg"), "-f", "segment", "-segment_time", String(CHUNK_SECONDS), "-c", "copy", path.join(dir, "part-%03d.ogg")]);
    const parts = (await readdir(dir)).filter((f) => f.startsWith("part-")).sort();
    return await Promise.all(parts.map((f) => readFile(path.join(dir, f))));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function inChunks(audio: Uint8Array, one: (chunk: Uint8Array) => Promise<Segment[]>): Promise<Segment[]> {
  const out: Segment[] = [];
  for (const [i, chunk] of (await splitAudio(audio)).entries()) {
    for (const s of await one(chunk)) out.push({ start: s.start + i * CHUNK_SECONDS, text: s.text });
  }
  return out;
}

const segmentsOf = (json: { text?: string; segments?: { start?: number; text?: string }[] }): Segment[] =>
  json.segments?.length
    ? json.segments.map((s) => ({ start: Number(s.start ?? 0), text: String(s.text ?? "").trim() })).filter((s) => s.text)
    : json.text?.trim()
      ? [{ start: 0, text: json.text.trim() }]
      : [];

export function cloudflareWhisper(accountId: string, token: string, model = "@cf/openai/whisper-large-v3-turbo", fetchFn: typeof fetch = fetch): SpeechToText {
  return {
    name: model,
    transcribe: (audio) =>
      inChunks(audio, async (chunk) => {
        const res = await fetchFn(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          // vad_filter drops long silences, where Whisper otherwise invents words
          body: JSON.stringify({ audio: Buffer.from(chunk).toString("base64"), vad_filter: true }),
        });
        if (!res.ok) throw new Error(`whisper failed: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
        return segmentsOf(((await res.json()) as { result?: object }).result ?? {});
      }),
  };
}

// whisper.cpp's whisper-server or anything with the OpenAI-style /audio/transcriptions
export function openAiWhisper(url: string, fetchFn: typeof fetch = fetch): SpeechToText {
  return {
    name: "local-whisper",
    transcribe: (audio) =>
      inChunks(audio, async (chunk) => {
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(chunk)], { type: "audio/ogg" }), "audio.ogg");
        form.append("response_format", "verbose_json");
        const res = await fetchFn(url, { method: "POST", body: form });
        if (!res.ok) throw new Error(`local whisper failed: ${res.status}`);
        return segmentsOf((await res.json()) as object);
      }),
  };
}

export function chatModel(url: string, apiKey: string, model: string, opts: { reasoningEffort?: string; fetchFn?: typeof fetch } = {}): Summariser {
  const fetchFn = opts.fetchFn ?? fetch;
  return {
    name: model,
    async chat(system, user) {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
          messages: [{ role: "system", content: system }, { role: "user", content: user }],
        }),
      });
      if (!res.ok) throw new Error(`summary failed: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
      const data = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
      const content = data.choices?.[0]?.message?.content?.trim();
      if (!content) throw new Error("summary came back empty");
      return content;
    },
  };
}

// the first provider that works wins; the name of the one used is returned for the record
export async function firstWorking<P extends { name: string }, R>(chain: P[], call: (p: P) => Promise<R>): Promise<{ result: R; used: string }> {
  let last: unknown = new Error("no AI provider is set up");
  for (const p of chain) {
    try {
      return { result: await call(p), used: p.name };
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

export interface AiChains {
  speech: SpeechToText[];
  summary: Summariser[];
}

export function aiFromEnv(env: NodeJS.ProcessEnv = process.env): AiChains | null {
  if (env.AI_NOTES !== "on") return null;
  const speech: SpeechToText[] = [];
  const summary: Summariser[] = [];
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_AI_TOKEN: token } = env;
  if (account && token) {
    speech.push(cloudflareWhisper(account, token, env.WHISPER_MODEL || undefined));
    summary.push(chatModel(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`, token, env.AI_SUMMARY_MODEL || "@cf/openai/gpt-oss-20b", { reasoningEffort: "low" }));
  }
  if (env.WHISPER_FALLBACK_URL) speech.push(openAiWhisper(env.WHISPER_FALLBACK_URL));
  if (env.LLM_FALLBACK_URL && env.LLM_FALLBACK_MODEL) summary.push(chatModel(env.LLM_FALLBACK_URL, "none", env.LLM_FALLBACK_MODEL));
  return speech.length && summary.length ? { speech, summary } : null;
}

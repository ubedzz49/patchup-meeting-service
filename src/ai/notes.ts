import { firstWorking, type AiChains, type Segment } from "./providers.js";

// one sitting's transcript: each speaker's own recording is transcribed separately, so every line
// knows who said it, then the lines are merged in time order

export interface SpeakerAudio {
  identity: string;
  startedAtMs: number;
  audio: () => Promise<Uint8Array>;
}

export function formatOffset(seconds: number): string {
  const t = Math.max(0, Math.floor(seconds));
  const mmss = `${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
  return t >= 3600 ? `${Math.floor(t / 3600)}:${mmss}` : mmss;
}

export function mergeLines(tracks: { speaker: string; startedAtMs: number; segments: Segment[] }[]): string {
  if (!tracks.length) return "";
  const t0 = Math.min(...tracks.map((t) => t.startedAtMs));
  return tracks
    .flatMap((t) => t.segments.map((s) => ({ at: (t.startedAtMs - t0) / 1000 + s.start, line: `${t.speaker}: ${s.text.trim()}` })))
    .filter((l) => !/:\s*$/.test(l.line))
    .sort((a, b) => a.at - b.at)
    .map((l) => `[${formatOffset(l.at)}] ${l.line}`)
    .join("\n");
}

export const SUMMARY_PROMPT = `You help a family mediation panel in India (a psychologist, and sometimes a religious scholar) keep private notes. You get the transcript of one sitting, with each line's speaker.
Write a short summary for the panel in English (translate if people spoke Hindi, Urdu or another language), with exactly these four headings, each followed by 2 to 5 short lines that start with "- ":
What was said
Feelings underneath
Common ground
Open questions for the next sitting
Use people's first names. Stay neutral: never take sides, diagnose, judge or give advice. Never add anything that is not in the transcript.
If almost nothing was said, reply with exactly: Too little was said to summarise.`;

// whole words only, a minimum before a summary is worth asking for
const MIN_WORDS = 12;

export async function buildNotes(ai: AiChains, tracks: SpeakerAudio[], names: Record<string, string>, label: string) {
  const heard: { speaker: string; startedAtMs: number; segments: Segment[] }[] = [];
  let speechModel = "";
  for (const t of tracks) {
    const bytes = await t.audio();
    const { result, used } = await firstWorking(ai.speech, (p) => p.transcribe(bytes));
    speechModel = used;
    heard.push({ speaker: names[t.identity] ?? "Someone", startedAtMs: t.startedAtMs, segments: result });
  }
  const transcript = mergeLines(heard);
  const words = transcript.replace(/\[[^\]]+\][^:]+:/g, " ").split(/\s+/).filter(Boolean).length;
  if (words < MIN_WORDS) return { status: "empty" as const, transcript, summary: null, model: speechModel };
  const { result: summary, used } = await firstWorking(ai.summary, (p) => p.chat(SUMMARY_PROMPT, `Sitting: ${label}\n\n${transcript}`));
  return { status: "done" as const, transcript, summary: summary.replace(/\*\*/g, "").trim(), model: `${speechModel} + ${used}` };
}

import { describe, expect, it } from "vitest";
import { buildNotes, formatOffset, mergeLines } from "./notes.js";
import { firstWorking } from "./providers.js";

describe("ai notes", () => {
  it("merges each speaker's lines in time order", () => {
    const text = mergeLines([
      { speaker: "Sana", startedAtMs: 1000, segments: [{ start: 0, text: "I only wanted to be heard." }, { start: 20, text: "Yes." }] },
      { speaker: "Dr. Meera Kapoor (psychologist)", startedAtMs: 6000, segments: [{ start: 0, text: "Tell me more." }, { start: 30, text: " " }] },
    ]);
    expect(text).toBe("[00:00] Sana: I only wanted to be heard.\n[00:05] Dr. Meera Kapoor (psychologist): Tell me more.\n[00:20] Sana: Yes.");
    expect(formatOffset(3725)).toBe("1:02:05");
  });

  it("falls back to the next provider when one fails", async () => {
    const out = await firstWorking([{ name: "a" }, { name: "b" }], async (p) => {
      if (p.name === "a") throw new Error("quota");
      return 42;
    });
    expect(out).toEqual({ result: 42, used: "b" });
  });

  it("builds a summary from transcribed tracks, and skips it when little was said", async () => {
    const said = "We have not spoken since the wedding and I miss my brother more than I can say";
    const ai = {
      speech: [{ name: "stt", transcribe: async (b: Uint8Array) => [{ start: 0, text: b.length ? said : "Hi" }] }],
      summary: [{ name: "llm", chat: async (_s: string, u: string) => `**What was said**\n- ${u.includes("Imran") ? "Imran misses Salman" : "?"}` }],
    };
    const tracks = [{ identity: "party:1", startedAtMs: 0, audio: async () => new Uint8Array([1]) }];
    const done = await buildNotes(ai, tracks, { "party:1": "Imran" }, "Imran's call");
    expect(done).toMatchObject({ status: "done", model: "stt + llm", summary: "What was said\n- Imran misses Salman" });
    const empty = await buildNotes(ai, [{ ...tracks[0], audio: async () => new Uint8Array() }], {}, "x");
    expect(empty.status).toBe("empty");
  });
});

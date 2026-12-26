import { describe, expect, it } from "vitest";
import { computeAttendance } from "./attendance.js";

const m = (n: number) => n * 60_000;

describe("computeAttendance", () => {
  it("bills only time with an expert and a party together", () => {
    const r = computeAttendance(
      [
        { identity: "expert:e1", from: m(0), to: m(50) },
        { identity: "party:p1", from: m(5), to: m(60) },
        { identity: "party:p2", from: m(10), to: m(20) },
      ],
      60,
    );
    expect(r.billableMinutes).toBe(45);
    expect(r.expertsPresent).toEqual(["e1"]);
    expect(r.partiesPresent.sort()).toEqual(["p1", "p2"]);
  });
  it("merges rejoins and caps at the planned length", () => {
    const r = computeAttendance(
      [
        { identity: "expert:e1", from: m(0), to: m(30) },
        { identity: "expert:e1", from: m(32), to: m(90) },
        { identity: "expert:e2", from: m(0), to: m(90) },
        { identity: "party:p1", from: m(0), to: m(90) },
      ],
      60,
    );
    expect(r.billableMinutes).toBe(60);
  });
  it("ignores joins under 30 seconds and bills huddles nothing", () => {
    const r = computeAttendance([{ identity: "expert:e1", from: 0, to: 10_000 }, { identity: "expert:e2", from: 0, to: m(10) }], 10);
    expect(r).toEqual({ billableMinutes: 0, expertsPresent: ["e2"], partiesPresent: [] });
  });
});

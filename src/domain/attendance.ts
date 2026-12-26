export interface Interval {
  identity: string;
  from: number; // ms
  to: number; // ms
}

// merges overlapping intervals into a sorted, disjoint list
function union(xs: [number, number][]): [number, number][] {
  const s = [...xs].filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const out: [number, number][] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function overlapMs(a: [number, number][], b: [number, number][]): number {
  let i = 0;
  let j = 0;
  let total = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]);
    const hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) total += hi - lo;
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return total;
}

// billed time is when at least one expert and at least one party were in the room together,
// rounded to the nearest minute and never more than planned. A huddle (no parties) bills nothing
export function computeAttendance(intervals: Interval[], plannedMinutes: number) {
  const experts = union(intervals.filter((x) => x.identity.startsWith("expert:")).map((x) => [x.from, x.to]));
  const parties = union(intervals.filter((x) => x.identity.startsWith("party:")).map((x) => [x.from, x.to]));
  const minutes = Math.min(plannedMinutes, Math.round(overlapMs(experts, parties) / 60_000));
  const present = (prefix: string) => [...new Set(intervals.filter((x) => x.identity.startsWith(prefix) && x.to - x.from >= 30_000).map((x) => x.identity.slice(prefix.length)))];
  // someone counts as present only after 30 seconds in the room, so a mis-click join isn't attendance
  return { billableMinutes: minutes, expertsPresent: present("expert:"), partiesPresent: present("party:") };
}

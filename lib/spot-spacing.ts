// Keeps a campaign's spots from landing too close together on the same day
// (for example 8am and 9am). Break keys look like "<day>-<minuteOfDay>".
// The gap is a preference, not a hard rule: if there aren't enough breaks
// far enough apart, the picker falls back to the widest gaps available so
// the campaign still gets its full number of spots.

function parseKey(key: string): { day: number; min: number } {
  const [day, min] = key.split('-').map(Number);
  return { day, min };
}

// Minutes to the nearest already-chosen spot on the same day (Infinity if none).
export function nearestGap(key: string, chosen: string[]): number {
  const k = parseKey(key);
  let best = Infinity;
  for (const c of chosen) {
    const o = parseKey(c);
    if (o.day === k.day) best = Math.min(best, Math.abs(o.min - k.min));
  }
  return best;
}

// Reorders candidate keys so the first `count` of them respect the minimum
// gap (given in hours) against each other and against `taken` keys already
// placed. Keys are kept in their incoming (preferred) order wherever possible.
export function reorderForGap(keys: string[], count: number, gapHours: number, taken: string[] = []): string[] {
  const gapMin = Math.max(0, Number(gapHours) || 0) * 60;
  if (gapMin <= 0 || count <= 0) return keys;
  const chosen: string[] = [];
  const deferred: string[] = [];
  for (const k of keys) {
    if (chosen.length < count && nearestGap(k, [...taken, ...chosen]) >= gapMin) chosen.push(k);
    else deferred.push(k);
  }
  while (chosen.length < count && deferred.length > 0) {
    const all = [...taken, ...chosen];
    let bestIdx = 0;
    for (let i = 1; i < deferred.length; i++) {
      if (nearestGap(deferred[i], all) > nearestGap(deferred[bestIdx], all)) bestIdx = i;
    }
    chosen.push(deferred.splice(bestIdx, 1)[0]);
  }
  return [...chosen, ...deferred];
}

// For an edited campaign: of the spots it already has, keep the ones that
// respect the minimum gap and hand back the rest, so only those get picked
// again. Spots are taken in time order, so the earliest in each day stays
// put. Nothing is dropped when the gap is 0.
export function keepSpotsRespectingGap<T extends { day: number; name: string }>(
  spots: T[],
  gapHours: number,
  minuteOf: (name: string) => number
): T[] {
  const gapMin = Math.max(0, Number(gapHours) || 0) * 60;
  if (gapMin <= 0) return spots;
  const ordered = [...spots].sort((a, b) => (a.day - b.day) || (minuteOf(a.name) - minuteOf(b.name)));
  const kept: T[] = [];
  const keptKeys: string[] = [];
  for (const s of ordered) {
    const key = `${s.day}-${minuteOf(s.name)}`;
    if (nearestGap(key, keptKeys) >= gapMin) { kept.push(s); keptKeys.push(key); }
  }
  return kept;
}

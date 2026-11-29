// What the activity charts run along: distance or elapsed time. One choice for every chart, kept on this device.

export type ChartX = "km" | "sec";

export const CHART_X = "cadence_chart_x";

/** Steps for a time axis, in seconds: round minutes and hours, so ticks land on 0:30, 1:00 rather than on 1000 s. */
const STEPS = [30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 5400, 7200, 10800, 14400];

/** About `count` round ticks from `lo` to `hi` seconds. */
export function timeTicks(lo: number, hi: number, count = 5): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const step = STEPS.find((s) => span / s <= count) ?? STEPS.at(-1)!;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}

/** A time tick: 1h 30m, 45m, or 2m 30s when a step is under a minute. */
export function timeTick(secs: number): string {
  const s = Math.round(secs);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  return ss ? `${m}m ${String(ss).padStart(2, "0")}s` : `${m}m`;
}

/** Seconds into the activity at `km`, read off points sorted by distance (linear between them). */
export function secAtKm(points: { km: number; sec: number }[], km: number): number {
  if (!points.length) return 0;
  if (km <= points[0]!.km) return points[0]!.sec;
  let lo = 0;
  let hi = points.length - 1;
  if (km >= points[hi]!.km) return points[hi]!.sec;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.km <= km) lo = mid;
    else hi = mid;
  }
  const a = points[lo]!;
  const b = points[hi]!;
  return b.km === a.km ? a.sec : a.sec + ((km - a.km) / (b.km - a.km)) * (b.sec - a.sec);
}

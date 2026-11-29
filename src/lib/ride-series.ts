// Ride streams reduced to a few hundred points for charting speed, power, heart rate and cadence along the distance.

type Streams = {
  time: number[];
  distance: number[];
  watts: (number | null)[];
  heartrate: (number | null)[];
  cadence?: (number | null)[] | undefined;
  /** W′ balance per sample (% of W′), when CP is known. */
  wbal?: number[] | undefined;
  /** Grade-adjusted speed per sample (m/s), on runs. */
  gap?: number[] | undefined;
};

export type SeriesPoint = {
  km: number;
  /** Seconds since the start, stops included: where the point sits on a time axis. */
  sec: number;
  speed: number | null;
  watts: number | null;
  hr: number | null;
  /** Null all along when nothing measured it: a stream of zeros is a missing sensor, not a chart. */
  cadence: number | null;
  /** Lowest W′ balance in the bucket (% of W′): the deepest point of an effort must not be averaged away. */
  wbal: number | null;
  /** Grade-adjusted speed (km/h), on runs. */
  gap?: number | null;
};

const mean = (xs: (number | null | undefined)[]) => {
  let sum = 0;
  let n = 0;
  for (const x of xs)
    if (x != null) {
      sum += x;
      n++;
    }
  return n ? sum / n : null;
};

/**
 * Consecutive samples averaged into about `points` buckets (at least 5 samples each, which also smooths power).
 * Speed is each bucket's distance over its elapsed time, so stops show as slow stretches.
 */
export function rideSeries(s: Streams, points = 500): SeriesPoint[] {
  const n = Math.min(s.time.length, s.distance.length);
  const step = Math.max(5, Math.ceil(n / points));
  const out: SeriesPoint[] = [];
  const cadence = s.cadence?.some((c) => c != null && c > 0) ? s.cadence : null;
  for (let i = 0; i + 1 < n; i += step) {
    const j = Math.min(i + step, n - 1);
    const dt = s.time[j]! - s.time[i]!;
    const dd = s.distance[j]! - s.distance[i]!;
    out.push({
      km: (s.distance[i]! + dd / 2) / 1000,
      sec: s.time[i]! - s.time[0]! + dt / 2,
      speed: dt > 0 ? (dd / dt) * 3.6 : null,
      watts: mean(s.watts.slice(i, j)),
      hr: mean(s.heartrate.slice(i, j)),
      cadence: cadence ? mean(cadence.slice(i, j)) : null,
      wbal: s.wbal?.length ? Math.min(...s.wbal.slice(i, j)) : null,
      ...(s.gap ? { gap: (mean(s.gap.slice(i, j)) ?? 0) * 3.6 } : {}),
    });
  }
  return out;
}

/**
 * The heart-rate y axis: from 80 bpm, or from the activity's lowest reading when that is under 80.
 * A 0 is a sensor dropout, not a reading. Ticks are spelled out because Recharts would round the start down.
 */
export function hrAxis(
  activity: (number | null)[],
  top: number | null,
): { domain: [number, number]; ticks: number[] } {
  let low = 80;
  for (const x of activity) if (x != null && x > 0 && x < low) low = x;
  const from = Math.floor(low);
  const step = (top ?? from) - from > 100 ? 40 : 20;
  const to = Math.max(from + step, Math.ceil((top ?? from) / step) * step);
  const ticks = [from];
  for (let v = (Math.floor(from / step) + 1) * step; v <= to; v += step)
    if (v - from >= step / 2) ticks.push(v);
  return { domain: [from, to], ticks };
}

export type StretchStats = {
  speed: { avg: number | null; max: number | null };
  watts: { avg: number | null; max: number | null };
  hr: { avg: number | null; max: number | null };
  cadence: { avg: number | null; max: number | null };
};

/** C: slower than this between two samples is standing still, and stays out of the average speed. */
const MOVING = 0.5;
/** C: the top speed is held over this many seconds, so one GPS jump doesn't make it. */
const SPEED_HELD = 5;

/**
 * Average and top values over one stretch of the ride (from `fromKm` to `toKm`), from the full samples rather than the
 * chart's buckets, which would smooth the peaks away. Speeds in km/h, the average over moving time. A 0 heart rate or
 * cadence is a missing reading or freewheeling, as in the ride's own averages; power keeps its zeros.
 */
export function stretchStats(s: Streams, fromKm: number, toKm: number): StretchStats {
  const n = Math.min(s.time.length, s.distance.length);
  const from = fromKm * 1000;
  const to = toKm * 1000;
  const inside: number[] = [];
  for (let i = 0; i < n; i++) if (s.distance[i]! >= from && s.distance[i]! <= to) inside.push(i);
  const pick = (xs: (number | null)[] | undefined, zeros: boolean) =>
    inside.map((i) => xs?.[i] ?? null).filter((x): x is number => x != null && (zeros || x > 0));
  const stat = (xs: number[]) => ({
    avg: xs.length ? xs.reduce((t, x) => t + x, 0) / xs.length : null,
    max: xs.reduce<number | null>((m, x) => (m == null || x > m ? x : m), null),
  });

  let moved = 0;
  let movingTime = 0;
  let top: number | null = null;
  for (let k = 1; k < inside.length; k++) {
    const i = inside[k - 1]!;
    const j = inside[k]!;
    const dt = s.time[j]! - s.time[i]!;
    const dd = s.distance[j]! - s.distance[i]!;
    if (dt > 0 && dd / dt >= MOVING) {
      moved += dd;
      movingTime += dt;
    }
    const back = inside[Math.max(0, k - SPEED_HELD)]!;
    const span = s.time[j]! - s.time[back]!;
    if (span >= SPEED_HELD) {
      const v = ((s.distance[j]! - s.distance[back]!) / span) * 3.6;
      if (top == null || v > top) top = v;
    }
  }
  return {
    speed: { avg: movingTime > 0 ? (moved / movingTime) * 3.6 : null, max: top },
    watts: stat(pick(s.watts, true)),
    hr: stat(pick(s.heartrate, false)),
    cadence: stat(pick(s.cadence, false)),
  };
}

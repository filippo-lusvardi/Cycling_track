// intervals.icu API, called straight from the browser (the API allows CORS).
import { del as idbDel, get as idbGet, set as idbSet } from "idb-keyval";
import { toast } from "sonner";
import { z } from "zod";
import { briochesIn } from "./brioches";
import { monkeyIn } from "./monkey";
import { garminAttribution } from "./garmin";
import { t } from "./i18n";
import { API_KEY, GARMIN, readSetting, RUN_THRESHOLD_ICU, writeSetting } from "./settings";
import { runSummary, summaryRunLoad, type RunSummary } from "./run-metrics";
import type { RideRef } from "./segment-engine";
import { streamBuckets, type Bucket } from "./distribution";
import { trackFromStreams, type TrackLike } from "./segments";
import { isOutdoorActivity, isSport, knownRunThreshold, type MainSport } from "./sport";
import { parseWorkout } from "./workout";
import { ratingIn } from "./plan/rating";
import type { Rating } from "./plan/types";

/** Missing or rejected API key: the UI sends the user to Settings. */
export class AuthError extends Error {
  constructor(message = "intervals.icu API key missing or rejected") {
    super(message);
    this.name = "AuthError";
  }
}

async function icu<T>(path: string, init?: RequestInit): Promise<T> {
  const key = readSetting<string>(API_KEY);
  if (!key) throw new AuthError();
  const res = await fetch(`https://intervals.icu/api/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Basic ${btoa(`API_KEY:${key}`)}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401 || res.status === 403) throw new AuthError();
  if (!res.ok) {
    console.error("intervals.icu error", res.status, await res.text());
    throw new Error(
      t(
        `Couldn't reach intervals.icu (${res.status})`,
        `intervals.icu non è raggiungibile (${res.status})`,
      ),
    );
  }
  // Some writes (DELETE) answer with an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

export type Wellness = {
  id: string;
  ctl: number | null;
  atl: number | null;
  rampRate: number | null;
  weight: number | null;
  bodyFat: number | null;
  hrv: number | null;
  sleepSecs: number | null;
  sleepQuality: number | null;
  soreness: number | null;
  fatigue: number | null;
  stress: number | null;
  mood: number | null;
  motivation: number | null;
  eftp: number | null;
  wPrime: number | null;
  pMax: number | null;
  comments: string | null;
};

export type Activity = {
  id: string;
  name: string | null;
  type: string | null;
  start_date_local: string;
  distance: number | null;
  moving_time: number | null;
  total_elevation_gain: number | null;
  icu_training_load: number | null;
  icu_average_watts: number | null;
  icu_weighted_avg_watts: number | null;
  average_heartrate: number | null;
  max_heartrate: number | null;
  icu_intensity: number | null;
  calories: number | null;
  /** Total work (J), for fuelling. */
  joules?: number | null;
  average_speed: number | null;
  zoneTimes: number[];
  /** Seconds in each heart-rate zone, when intervals.icu gives them. */
  hrZoneTimes?: number[];
  decoupling: number | null;
  efficiency: number | null;
  /** Recorded on a home trainer (indoor), even when the type says Ride. */
  trainer: boolean;
  /** How the ride felt, intervals.icu's 1–5 scale (1 strong … 5 weak); null when not rated. */
  feel: number | null;
  /** Brioches eaten on the way, from the "Brioches: n" line in the description: birds on its branch. */
  brioches: number;
  /** A monkey on your back on this ride, from the "Monkey: yes" line in the description: it hangs from its branch. */
  monkey?: boolean;
  /** How a planned session went against the plan, from the "Plan: harder" line in the description. */
  planRating?: Rating | null;
  /** "Garmin <device>" when recorded on a Garmin, shown with the activity's data (see lib/garmin). */
  garmin: string | null;
};

export type ActivityDetail = Activity & {
  description: string | null;
  icu_ftp: number | null;
  max_speed: number | null;
  average_cadence: number | null;
  icu_intervals?: {
    id: number;
    label: string | null;
    type: string | null;
    moving_time: number | null;
    average_watts: number | null;
    average_heartrate: number | null;
    start_time: number | null;
    end_time: number | null;
  }[];
  zoneTimes: number[];
};

function sport(w: Record<string, unknown>) {
  const info = Array.isArray(w["sportInfo"]) ? (w["sportInfo"] as Record<string, unknown>[]) : [];
  const ride = info.find((i) => i["type"] === "Ride") ?? info[0];
  return {
    eftp: (ride?.["eftp"] as number) ?? null,
    wPrime: (ride?.["wPrime"] as number) ?? null,
    pMax: (ride?.["pMax"] as number) ?? null,
  };
}

const pickWellness = (w: Record<string, unknown>): Wellness => ({
  id: String(w["id"]),
  ctl: (w["ctl"] as number) ?? null,
  atl: (w["atl"] as number) ?? null,
  rampRate: (w["rampRate"] as number) ?? null,
  weight: (w["weight"] as number) ?? null,
  bodyFat: (w["bodyFat"] as number) ?? null,
  hrv: (w["hrv"] as number) ?? null,
  sleepSecs: (w["sleepSecs"] as number) ?? null,
  sleepQuality: (w["sleepQuality"] as number) ?? null,
  soreness: (w["soreness"] as number) ?? null,
  fatigue: (w["fatigue"] as number) ?? null,
  stress: (w["stress"] as number) ?? null,
  mood: (w["mood"] as number) ?? null,
  motivation: (w["motivation"] as number) ?? null,
  ...sport(w),
  comments: (w["comments"] as string) ?? null,
});

/** A run intervals.icu has no load or intensity for (no threshold pace or heart rate there) still counts. */
function fillRunNumbers(a: Activity): Activity {
  if (!isSport(a, "run") || (a.icu_training_load != null && a.icu_intensity != null)) return a;
  const threshold = knownRunThreshold();
  if (!threshold || !a.average_speed) return a;
  return {
    ...a,
    icu_training_load:
      a.icu_training_load ?? summaryRunLoad(a.moving_time, a.average_speed, threshold),
    icu_intensity: a.icu_intensity ?? Math.round((a.average_speed / threshold) * 1000) / 10,
  };
}

const pickActivity = (a: Record<string, unknown>): Activity => fillRunNumbers(pickRawActivity(a));

const pickRawActivity = (a: Record<string, unknown>): Activity => ({
  id: String(a["id"]),
  name: (a["name"] as string) ?? null,
  type: (a["type"] as string) ?? null,
  start_date_local: String(a["start_date_local"] ?? ""),
  distance: (a["distance"] as number) ?? null,
  moving_time: (a["moving_time"] as number) ?? null,
  total_elevation_gain: (a["total_elevation_gain"] as number) ?? null,
  icu_training_load: (a["icu_training_load"] as number) ?? null,
  icu_average_watts: (a["icu_average_watts"] as number) ?? null,
  icu_weighted_avg_watts: (a["icu_weighted_avg_watts"] as number) ?? null,
  average_heartrate: (a["average_heartrate"] as number) ?? null,
  max_heartrate: (a["max_heartrate"] as number) ?? null,
  icu_intensity: (a["icu_intensity"] as number) ?? null,
  calories: (a["calories"] as number) ?? null,
  joules: (a["icu_joules"] as number) ?? null,
  average_speed: (a["average_speed"] as number) ?? null,
  zoneTimes: zoneSecs(a),
  ...(Array.isArray(a["icu_hr_zone_times"])
    ? { hrZoneTimes: a["icu_hr_zone_times"] as number[] }
    : {}),
  decoupling: (a["decoupling"] as number) ?? null,
  efficiency: (a["icu_efficiency_factor"] as number) ?? null,
  trainer: !!a["trainer"],
  feel: (a["feel"] as number) ?? null,
  brioches: briochesIn((a["description"] as string) ?? null),
  monkey: monkeyIn((a["description"] as string) ?? null),
  planRating: ratingIn((a["description"] as string) ?? null),
  garmin: garminAttribution(a["source"], a["device_name"]),
});

function zoneSecs(a: Record<string, unknown>): number[] {
  const z = Array.isArray(a["icu_zone_times"])
    ? (a["icu_zone_times"] as { id: string; secs: number }[])
    : [];
  return ["Z1", "Z2", "Z3", "Z4", "Z5", "Z6", "Z7"].map(
    (id) => z.find((x) => x.id === id)?.secs ?? 0,
  );
}

export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const rangeSchema = z.object({ oldest: day, newest: day });
const idSchema = z.string().regex(/^[\w-]+$/);

export type Range = z.infer<typeof rangeSchema>;

export async function getAthlete() {
  const a = await icu<Record<string, unknown>>(`/athlete/0`);
  // The weight set in the intervals.icu profile: the last fallback for per-kg numbers.
  const kg = Number(a["icu_weight"] ?? a["weight"]);
  return { id: String(a["id"]), name: (a["name"] as string) ?? null, weight: kg > 0 ? kg : null };
}

/** The ride zones set in intervals.icu: zone tops in watts and bpm, lowest zone first; empty when not set. */
export type RideZones = { ftp: number | null; power: number[]; hr: number[] };

type RawSettings = Record<string, unknown>;

/** A sport's settings among the athlete's: the first that lists it. */
const settingsFor = (all: RawSettings[], sport: MainSport) =>
  all.find(
    (s) =>
      Array.isArray(s["types"]) &&
      (s["types"] as string[]).includes(sport === "run" ? "Run" : "Ride"),
  );

async function allSportSettings(): Promise<RawSettings[]> {
  const a = await icu<RawSettings>(`/athlete/0`);
  return Array.isArray(a["sportSettings"]) ? (a["sportSettings"] as RawSettings[]) : [];
}

/**
 * What `threshold_pace` is measured in. The API's documentation doesn't say, so until it's been checked on a real
 * account (null) intervals.icu's pace is neither read nor written, and Cirmolo's own is used.
 */
export const ICU_PACE_UNIT: IcuPaceUnit | null = null;
export type IcuPaceUnit = "m/s" | "s/km";

/** intervals.icu's threshold pace → speed in m/s. */
export function icuPaceToSpeed(raw: unknown, unit: IcuPaceUnit | null = ICU_PACE_UNIT) {
  if (!unit || typeof raw !== "number" || !(raw > 0)) return null;
  return unit === "m/s" ? raw : 1000 / raw;
}
/** Speed in m/s → intervals.icu's threshold pace. */
export const speedToIcuPace = (speed: number, unit: IcuPaceUnit) =>
  unit === "m/s" ? speed : 1000 / speed;

/** Thresholds as the account's source holds them. `paceSynced` false: pace is Cirmolo's own, not the source's. */
export type AthleteThresholds = {
  /** intervals.icu has settings for this sport. */
  exists: boolean;
  paceSynced: boolean;
  ftp: number | null;
  lthr: number | null;
  maxHr: number | null;
  /** m/s. */
  pace: number | null;
};
export type ThresholdPatch = {
  ftp?: number | null;
  lthr?: number | null;
  maxHr?: number | null;
  /** m/s. */
  pace?: number | null;
};

export async function getThresholds(sport: MainSport): Promise<AthleteThresholds> {
  const s = settingsFor(await allSportSettings(), sport);
  const num = (k: string) => (typeof s?.[k] === "number" ? (s[k] as number) : null);
  return {
    exists: !!s,
    paceSynced: ICU_PACE_UNIT != null,
    ftp: sport === "run" ? null : num("ftp"),
    lthr: num("lthr"),
    maxHr: num("max_hr"),
    pace: icuPaceToSpeed(s?.["threshold_pace"]),
  };
}

/** The settings with `patch` applied, and whether a heart-rate value changed. Pure; what isn't patched stays as it was. */
export function patchedSettings(
  raw: RawSettings,
  patch: ThresholdPatch,
  unit: IcuPaceUnit | null = ICU_PACE_UNIT,
) {
  const next: RawSettings = { ...raw };
  if (patch.ftp != null) next["ftp"] = Math.round(patch.ftp);
  if (patch.lthr != null) next["lthr"] = Math.round(patch.lthr);
  if (patch.maxHr != null) next["max_hr"] = Math.round(patch.maxHr);
  if (patch.pace != null && unit) next["threshold_pace"] = speedToIcuPace(patch.pace, unit);
  return { next, hrChanged: next["lthr"] !== raw["lthr"] || next["max_hr"] !== raw["max_hr"] };
}

/**
 * Writes thresholds to intervals.icu: the sport's whole settings are read first and sent back with only these changed,
 * so nothing else is lost. Its heart-rate zones are recalculated only when a heart-rate value changed.
 */
export async function saveThresholds(sport: MainSport, patch: ThresholdPatch) {
  const found = settingsFor(await allSportSettings(), sport);
  if (!found) throw new Error(`No ${sport} settings on intervals.icu`);
  const id = String(found["id"]);
  const raw = await icu<RawSettings>(`/athlete/0/sport-settings/${idSchema.parse(id)}`);
  const { next, hrChanged } = patchedSettings(raw, patch);
  await icu(`/athlete/0/sport-settings/${idSchema.parse(id)}?recalcHrZones=${hrChanged}`, {
    method: "PUT",
    body: JSON.stringify(next),
  });
}

export async function getRideZones(sport: MainSport = "ride"): Promise<RideZones> {
  const all = await allSportSettings();
  // Kept for what can't wait for a query (see knownRunThreshold); gone again if intervals.icu has none.
  writeSetting(RUN_THRESHOLD_ICU, icuPaceToSpeed(settingsFor(all, "run")?.["threshold_pace"]));
  const ride = settingsFor(all, sport);
  // A run's zones are its heart rate here; pace zones follow Cirmolo's threshold pace (see run-metrics).
  if (sport === "run")
    return {
      ftp: null,
      power: [],
      hr: Array.isArray(ride?.["hr_zones"]) ? (ride["hr_zones"] as number[]) : [],
    };
  const ftp = (ride?.["ftp"] as number) ?? null;
  const pct = Array.isArray(ride?.["power_zones"]) ? (ride["power_zones"] as number[]) : [];
  const hr = Array.isArray(ride?.["hr_zones"]) ? (ride["hr_zones"] as number[]) : [];
  return { ftp, power: ftp ? pct.map((p) => Math.round((ftp * p) / 100)) : [], hr };
}

export async function getWellness(range: Range) {
  const { oldest, newest } = rangeSchema.parse(range);
  const rows = await icu<Record<string, unknown>[]>(
    `/athlete/0/wellness?oldest=${oldest}&newest=${newest}`,
  );
  return rows.map(pickWellness);
}

export async function getActivities(range: Range) {
  const { oldest, newest } = rangeSchema.parse(range);
  const rows = await icu<Record<string, unknown>[]>(
    `/athlete/0/activities?oldest=${oldest}&newest=${newest}`,
  );
  const out = rows
    .map(pickActivity)
    .sort((a, b) => b.start_date_local.localeCompare(a["start_date_local"]));
  // Pages built from many activities (trends, curves, the Tree) carry Garmin's attribution once any came from one.
  if (out.some((a) => a.garmin) && !readSetting<boolean>(GARMIN)) writeSetting(GARMIN, true);
  return out;
}

export async function getActivity(id: string) {
  const a = await icu<Record<string, unknown>>(`/activity/${idSchema.parse(id)}?intervals=true`);
  const intervals = Array.isArray(a["icu_intervals"])
    ? (a["icu_intervals"] as Record<string, unknown>[]).map((i) => ({
        id: Number(i["id"]),
        label: (i["label"] as string) ?? null,
        type: (i["type"] as string) ?? null,
        moving_time: (i["moving_time"] as number) ?? null,
        average_watts: (i["average_watts"] as number) ?? null,
        average_heartrate: (i["average_heartrate"] as number) ?? null,
        start_time: (i["start_time"] as number) ?? null,
        end_time: (i["end_time"] as number) ?? null,
      }))
    : [];
  const detail: ActivityDetail = {
    ...pickActivity(a),
    description: (a["description"] as string) ?? null,
    icu_ftp: (a["icu_ftp"] as number) ?? null,
    max_speed: (a["max_speed"] as number) ?? null,
    average_cadence: (a["average_cadence"] as number) ?? null,
    icu_intervals: intervals,
    zoneTimes: zoneSecs(a),
  };
  return detail;
}

export const entrySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // null clears a value logged by mistake.
  weight: z.number().min(20).max(300).nullable().optional(),
  bodyFat: z.number().min(1).max(70).nullable().optional(),
  sleepSecs: z.number().int().min(0).max(86400).nullable().optional(),
  /** rMSSD in ms, typed in by accounts without intervals.icu (which gets it from the watch). */
  hrv: z.number().min(5).max(300).nullable().optional(),
  // Null clears an answer: undoing one typed into the bar.
  sleepQuality: z.number().int().min(1).max(4).nullable().optional(),
  soreness: z.number().int().min(1).max(4).optional(),
  fatigue: z.number().int().min(1).max(4).nullable().optional(),
  stress: z.number().int().min(1).max(4).nullable().optional(),
  mood: z.number().int().min(1).max(4).nullable().optional(),
  motivation: z.number().int().min(1).max(4).optional(),
  comments: z.string().max(1000).nullable().optional(),
});

export type WellnessEntry = z.infer<typeof entrySchema>;

export async function saveWellnessEntry(entry: WellnessEntry) {
  const { date, ...fields } = entrySchema.parse(entry);
  const body: Record<string, unknown> = { id: date };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== "") body[k] = v;
  await icu(`/athlete/0/wellness/${date}`, { method: "PUT", body: JSON.stringify(body) });
  return { ok: true as const };
}

export type Track = Required<TrackLike>;

type StreamRow = { type: string; data?: (number | null)[]; data2?: (number | null)[] };

export type RideStreams = Awaited<ReturnType<typeof downloadStreams>>;

// Full-resolution streams are big (~400 KB a ride), so only the most recently opened rides keep them.
const STREAMS_KEPT = 50;
const LRU = "streams-lru";

async function fetchStreams(id: string): Promise<RideStreams> {
  const key = `streams:v2:${id}`;
  try {
    const hit = await idbGet<RideStreams>(key);
    if (hit) {
      void touchStreams(id);
      return hit;
    }
  } catch {
    /* IndexedDB unavailable: fall through to the network */
  }
  const s = await downloadStreams(id);
  idbSet(key, s)
    .then(() => touchStreams(id))
    .catch(() => {});
  return s;
}

/** Mark a ride's streams as just used, dropping the least recently used beyond the limit. */
async function touchStreams(id: string) {
  const order = [id, ...((await idbGet<string[]>(LRU)) ?? []).filter((x) => x !== id)];
  for (const old of order.slice(STREAMS_KEPT)) await idbDel(`streams:v2:${old}`);
  await idbSet(LRU, order.slice(0, STREAMS_KEPT));
}

async function downloadStreams(id: string) {
  const rows = await icu<StreamRow[]>(
    `/activity/${id}/streams.json?types=time,distance,altitude,watts,heartrate,cadence,latlng`,
  );
  const get = (t: string) => rows.find((r) => r.type === t);
  return {
    time: (get("time")?.data ?? []) as number[],
    distance: (get("distance")?.data ?? []) as number[],
    altitude: (get("altitude")?.data ?? []) as number[],
    watts: get("watts")?.data ?? [],
    heartrate: get("heartrate")?.data ?? [],
    cadence: get("cadence")?.data ?? [],
    lat: (get("latlng")?.data ?? []) as number[],
    lng: (get("latlng")?.data2 ?? []) as number[],
  };
}

/** Full-resolution streams for one ride (for climbs and the custom-segment tool). */
export async function getStreams(id: string) {
  return fetchStreams(idSchema.parse(id));
}

/** Just a ride's 1 Hz power, for analyses over many rides (much smaller than the full streams, and not cached here). */
export async function getRideWatts(id: string): Promise<(number | null)[]> {
  const rows = await icu<StreamRow[]>(`/activity/${idSchema.parse(id)}/streams.json?types=watts`);
  return rows.find((r) => r.type === "watts")?.data ?? [];
}

export type Histograms = { power: Bucket[]; hr: Bucket[] };

// A recap asks for many at once: a few at a time is plenty, and kinder to intervals.icu.
const HIST_AT_ONCE = 4;
let histRunning = 0;
const histWaiting: (() => void)[] = [];
async function histSlot<T>(run: () => Promise<T>): Promise<T> {
  if (histRunning >= HIST_AT_ONCE) await new Promise<void>((go) => histWaiting.push(go));
  histRunning++;
  try {
    return await run();
  } finally {
    histRunning--;
    histWaiting.shift()?.();
  }
}

/**
 * Time per bucket of power and heart rate for one activity, worked out here from its streams and kept on this device:
 * finished activities don't change. Only these two streams are read, or the full copy if it's already here.
 */
export async function getHistograms(rawId: string): Promise<Histograms> {
  const id = idSchema.parse(rawId);
  const key = `hist:v2:${id}`;
  const hit = await idbGet<Histograms>(key).catch(() => undefined);
  if (hit) return hit;
  const full = await idbGet<RideStreams>(`streams:v2:${id}`).catch(() => undefined);
  let watts = full?.watts;
  let heartrate = full?.heartrate;
  if (!full) {
    const rows = await histSlot(() =>
      icu<StreamRow[]>(`/activity/${id}/streams.json?types=watts,heartrate`),
    );
    watts = rows.find((r) => r.type === "watts")?.data;
    heartrate = rows.find((r) => r.type === "heartrate")?.data;
  }
  const out = {
    power: streamBuckets(watts ?? [], "power"),
    hr: streamBuckets(heartrate ?? [], "hr"),
  };
  idbSet(key, out).catch(() => {});
  return out;
}

/** Outdoor rides and runs (not trainer or virtual) in a date range, for the segment engine. */
export async function listOutdoorRides(from: string, to: string): Promise<RideRef[]> {
  const { oldest, newest } = rangeSchema.parse({ oldest: from, newest: to });
  const acts = await icu<Record<string, unknown>[]>(
    `/athlete/0/activities?oldest=${oldest}&newest=${newest}`,
  );
  return acts
    .filter((a) => {
      const type = String(a["type"] ?? "");
      return isOutdoorActivity({ type, trainer: !!a["trainer"] }) && Number(a["distance"]) > 3000;
    })
    .map((a) => {
      const type = String(a["type"] ?? "");
      return {
        id: String(a["id"]),
        name: (a["name"] as string) ?? null,
        date: String(a["start_date_local"] ?? ""),
        ...(isSport({ type }, "run") ? { sport: "run" as const } : {}),
      };
    });
}

const runSummaryKey = (id: string) => `run-summary:v1:${id}`;

/** What a run's streams give, worked out once and kept on this device; null for a run without streams. */
export async function getRunSummary(id: string): Promise<RunSummary | null> {
  const key = runSummaryKey(idSchema.parse(id));
  const hit = await idbGet<RunSummary | 0>(key).catch(() => undefined);
  if (hit !== undefined) return hit || null;
  return keepRunSummary(id, await downloadStreams(id));
}

function keepRunSummary(id: string, s: RideStreams): RunSummary | null {
  const summary = s.distance.length >= 60 ? runSummary(s) : null;
  void idbSet(runSummaryKey(id), summary ?? 0).catch(() => {});
  return summary;
}

/** Intervals.icu works out every run's load itself, so there's nothing to fill in afterwards. */
export const fillRunLoads = async () => {};

/** A ride's 20 m track straight from its streams (not kept in the streams cache), or null without GPS. */
export async function downloadRideTrack(ref: RideRef): Promise<Track | null> {
  const s = await downloadStreams(idSchema.parse(ref.id));
  // The same download serves a run's pace analysis, so it isn't fetched twice.
  if (ref.sport === "run") keepRunSummary(ref.id, s);
  return s.lat.length ? trackFromStreams(ref, s) : null;
}

/** Best value per length. On a heart-rate curve, `watts` holds bpm. */
export type PowerCurve = {
  id: string;
  label: string;
  secs: number[];
  watts: number[];
  /** The activities that set each value, as intervals.icu gives them. */
  activityIds?: string[];
  /** Read only from this many latest activities (Cirmolo's own store). */
  capped?: number;
};

/** Which rides a power curve is read from: indoors means a home trainer or a virtual ride. */
export type CurveWhere = "all" | "outdoor" | "indoor";

// intervals.icu's own activity filters, as its power curve page sends them.
const CURVE_FILTERS: Record<Exclude<CurveWhere, "all">, unknown[]> = {
  outdoor: [
    { field_id: "trainer", value: [false] },
    { field_id: "type", value: ["Ride", "GravelRide", "MountainBikeRide", "EBikeRide"] },
  ],
  indoor: [{ field_id: "trainer", value: [true] }],
};

async function readCurves(
  path: "power-curves" | "hr-curves",
  curves: string,
  type: "Ride" | "Run",
  where: CurveWhere = "all",
) {
  const filters =
    where === "all" ? "" : `&filters=${encodeURIComponent(JSON.stringify(CURVE_FILTERS[where]))}`;
  const r = await icu<{ list: Record<string, unknown>[] }>(
    `/athlete/0/${path}.json?curves=${curves}&type=${type}${filters}`,
  );
  return r.list.map((c) => ({
    id: String(c["id"]),
    label: String(c["label"] ?? c["id"]),
    secs: (c["secs"] as number[]) ?? [],
    watts:
      (path === "hr-curves" ? (c["values"] as number[]) : (c["watts"] as number[])) ??
      (c["values"] as number[]) ??
      (c["watts"] as number[]) ??
      [],
    ...(Array.isArray(c["activity_id"]) ? { activityIds: c["activity_id"] as string[] } : {}),
  })) as PowerCurve[];
}

const powerCurves = (curves: string, where: CurveWhere = "all") =>
  readCurves("power-curves", curves, "Ride", where);
const curveType = (sport: "ride" | "run") => (sport === "run" ? "Run" : "Ride");

export const getPowerCurves = (where: CurveWhere = "all") => powerCurves("42d,1y,all", where);

/** The highest heart rate held for each length, in the same stretches as the power curves. */
export const getHrCurves = (sport: "ride" | "run" = "ride") =>
  readCurves("hr-curves", "42d,1y,all", curveType(sport));

/** The highest heart rate held for each length in one stretch of days. */
export async function getHrCurveRange(
  from: string,
  to: string,
  sport: "ride" | "run" = "ride",
): Promise<PowerCurve | null> {
  const [curve] = await readCurves(
    "hr-curves",
    `r.${day.parse(from)}.${day.parse(to)}`,
    curveType(sport),
  );
  return curve ?? null;
}

/** The best power of one stretch of days. */
export async function getPowerCurveRange(from: string, to: string): Promise<PowerCurve | null> {
  const [curve] = await powerCurves(`r.${day.parse(from)}.${day.parse(to)}`);
  return curve ?? null;
}

export const manualSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** When it started, "18:30"; without it, the morning. */
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
  type: z.enum(["Ride", "VirtualRide", "Run", "Walk", "WeightTraining", "Swim", "Other"]),
  name: z.string().min(1).max(120),
  minutes: z.number().int().min(1).max(1440),
  distanceKm: z.number().min(0).max(1000).optional(),
  load: z.number().int().min(0).max(1000).optional(),
  rpe: z.number().int().min(1).max(10).optional(),
});

export type ManualActivity = z.infer<typeof manualSchema>;

/** Activity files intervals.icu reads itself: what OpenTracks (.gpx), a Garmin (.fit) or Zwift saves, also gzipped. */
export const ACTIVITY_FILE = /\.(fit|gpx|tcx)(\.gz)?$/i;

/**
 * One recorded activity sent to intervals.icu, which reads the file itself (streams, load, curves). "added" when it made a
 * new activity, "duplicate" when it had this file already (it de-dupes by the file's hash).
 */
export async function uploadActivityFile(file: File): Promise<"added" | "duplicate"> {
  const key = readSetting<string>(API_KEY);
  if (!key) throw new AuthError();
  const body = new FormData();
  body.append("file", file, file.name);
  // No Content-Type of our own: the browser writes the multipart one, with its boundary.
  const res = await fetch("https://intervals.icu/api/v1/athlete/0/activities", {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`API_KEY:${key}`)}` },
    body,
  });
  if (res.status === 401 || res.status === 403) throw new AuthError();
  if (!res.ok) {
    console.error("intervals.icu upload error", res.status, await res.text());
    throw new Error(`upload ${res.status}`);
  }
  return res.status === 201 ? "added" : "duplicate";
}

export async function createManualActivity(input: ManualActivity) {
  const data = manualSchema.parse(input);
  const made = await icu<{ id?: string | number } | null>(`/athlete/0/activities/manual`, {
    method: "POST",
    body: JSON.stringify({
      start_date_local: `${data.date}T${data.time ?? "09:00"}:00`,
      type: data.type,
      name: data.name,
      moving_time: data.minutes * 60,
      elapsed_time: data.minutes * 60,
      distance: data.distanceKm ? data.distanceKm * 1000 : undefined,
      icu_training_load: data.load,
      icu_rpe: data.rpe,
    }),
  });
  return { ok: true as const, id: made?.id != null ? String(made.id) : null };
}

export async function deleteActivity(id: string) {
  await icu(`/activity/${idSchema.parse(id)}`, { method: "DELETE" });
}

export type PlannedEvent = {
  id: string;
  date: string;
  /** Last day for a multi-day event (sick, injured, holiday…); null for a single day. */
  end: string | null;
  category: string;
  type: string | null;
  name: string | null;
  description: string | null;
  moving_time: number | null;
  icu_training_load: number | null;
  /** The activity intervals.icu paired with this event, when it did. */
  pairedActivityId?: string | null;
};

type PlanMark = Pick<PlannedEvent, "category" | "type"> & { description?: string | null };

/**
 * An activity of your own with nothing to follow: a workout with no text. Those saved earlier are notes marked by their
 * sport, and still count.
 */
export const isFreeRide = (e: PlanMark) =>
  (e.type === "Ride" || e.type === "Run") &&
  (e.category === "NOTE" || (e.category === "WORKOUT" && !e.description?.trim()));

/** What counts as planned for a day: a workout, a race, a free ride. A note of your own doesn't. */
export const isPlanned = (e: PlanMark) =>
  e.category === "WORKOUT" || e.category.startsWith("RACE") || isFreeRide(e);

/** Calendar events (planned workouts, notes, races) in a date range. */
export async function getEvents(range: Range): Promise<PlannedEvent[]> {
  const { oldest, newest } = rangeSchema.parse(range);
  const rows = await icu<Record<string, unknown>[]>(
    `/athlete/0/events.json?oldest=${oldest}&newest=${newest}`,
  );
  return rows.map((e) => ({
    id: String(e["id"]),
    date: String(e["start_date_local"] ?? "").slice(0, 10),
    end: lastDay(String(e["start_date_local"] ?? ""), (e["end_date_local"] as string) ?? null),
    category: String(e["category"] ?? ""),
    type: (e["type"] as string) ?? null,
    name: (e["name"] as string) ?? null,
    description: (e["description"] as string) ?? null,
    moving_time: (e["moving_time"] as number) ?? null,
    icu_training_load: (e["icu_training_load"] as number) ?? null,
    pairedActivityId: e["paired_activity_id"] != null ? String(e["paired_activity_id"]) : null,
  }));
}

/**
 * The last day a multi-day event covers. intervals.icu ends all-day events at midnight after their last day,
 * so an end at 00:00 belongs to the day before.
 */
export function lastDay(start: string, end: string | null): string | null {
  if (!end) return null;
  const from = start.slice(0, 10);
  let last = end.slice(0, 10);
  if (/T00:00(:00)?$/.test(end) && last > from) last = shiftDay(last, -1);
  return last > from ? last : null;
}

const shiftDay = (date: string, days: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** A stretch off the bike: intervals.icu's sick and injured calendar events. */
export type OffKind = "SICK" | "INJURED";
export const OFF_KINDS: OffKind[] = ["SICK", "INJURED"];

export const getOffEvents = async (range: Range) =>
  (await getEvents(range)).filter((e) => (OFF_KINDS as string[]).includes(e.category));

const offBody = (start: string, last: string) => ({
  start_date_local: `${start}T00:00:00`,
  end_date_local: `${shiftDay(last, 1)}T00:00:00`,
});

export async function createOffEvent(kind: OffKind, start: string, last: string) {
  day.parse(start);
  day.parse(last);
  await icu(`/athlete/0/events`, {
    method: "POST",
    body: JSON.stringify({
      category: kind,
      name: kind === "SICK" ? "Sick" : "Injured",
      ...offBody(start, last),
    }),
  });
}

export async function updateOffEvent(id: string, start: string, last: string) {
  day.parse(start);
  day.parse(last);
  await icu(`/athlete/0/events/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify(offBody(start, last)),
  });
}

/** A note on the calendar, with no sport, so the app counts it as nothing planned. */
export async function createNote(name: string, description: string, date: string): Promise<string> {
  const made = await icu<{ id: string | number }>(`/athlete/0/events?upsertOnUid=false`, {
    method: "POST",
    body: JSON.stringify({
      category: "NOTE",
      name: z.string().min(1).max(120).parse(name),
      description: z.string().max(10000).parse(description),
      start_date_local: `${day.parse(date)}T00:00:00`,
    }),
  });
  return String(made.id);
}

export async function updateNote(id: string, description: string, date: string) {
  await icu(`/athlete/0/events/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify({
      description: z.string().max(10000).parse(description),
      start_date_local: `${day.parse(date)}T00:00:00`,
    }),
  });
}

export async function deleteEvent(id: string) {
  await icu(`/athlete/0/events/${idSchema.parse(id)}`, { method: "DELETE" });
}

export const raceSchema = z.object({
  date: day,
  name: z.string().min(1).max(120),
  priority: z.enum(["A", "B", "C"]),
  type: z.enum(["Ride", "MountainBikeRide", "Run", "TrailRun"]),
  description: z.string().max(4000),
});

export type RaceEntry = z.infer<typeof raceSchema>;

const raceBody = (r: RaceEntry) => {
  const v = raceSchema.parse(r);
  return JSON.stringify({
    category: `RACE_${v.priority}`,
    start_date_local: `${v.date}T00:00:00`,
    name: v.name,
    type: v.type,
    description: v.description,
  });
};

/** A race on the intervals.icu calendar (RACE_A/B/C). */
export async function createRace(r: RaceEntry) {
  await icu(`/athlete/0/events`, { method: "POST", body: raceBody(r) });
}

export async function updateRace(id: string, r: RaceEntry) {
  await icu(`/athlete/0/events/${idSchema.parse(id)}`, { method: "PUT", body: raceBody(r) });
}

export const workoutSchema = z.object({
  name: z.string().min(1).max(120),
  type: z.string().min(1).max(40),
  description: z.string().max(10000),
  /** Worked out from the text; intervals.icu calculates its own, so only Cirmolo's store keeps these. */
  moving_time: z.number().nonnegative().nullable().optional(),
  icu_training_load: z.number().nonnegative().nullable().optional(),
});
export type WorkoutEntry = z.infer<typeof workoutSchema>;
export type LibraryWorkout = {
  id: string;
  name: string;
  type: string | null;
  description: string | null;
  moving_time: number | null;
  icu_training_load: number | null;
  /** Its folder or training plan on intervals.icu. */
  folder: string | null;
};

type IcuFolder = { id: number; name: string; type?: string };

const icuFolders = () => icu<IcuFolder[]>(`/athlete/0/folders`);

/** The library: intervals.icu's own, so what's there is here and the other way round. */
export async function getWorkouts(): Promise<LibraryWorkout[]> {
  const [rows, folders] = await Promise.all([
    icu<Record<string, unknown>[]>(`/athlete/0/workouts`),
    // Only names for the headings: the workouts still show without them.
    icuFolders().catch(() => [] as IcuFolder[]),
  ]);
  const names = new Map(folders.map((f) => [f.id, f.name]));
  return rows.map((w) => ({
    id: String(w["id"]),
    name: (w["name"] as string) ?? "",
    type: (w["type"] as string) ?? null,
    description: (w["description"] as string) ?? null,
    moving_time: (w["moving_time"] as number) ?? null,
    icu_training_load: (w["icu_training_load"] as number) ?? null,
    folder: names.get(w["folder_id"] as number) ?? null,
  }));
}

/** New workouts go in a folder of their own, so they don't mix with a training plan's. */
const CIRMOLO_FOLDER = "Cirmolo";
async function cirmoloFolder(): Promise<number> {
  const found = (await icuFolders()).find(
    (f) => f.name === CIRMOLO_FOLDER && (f.type ?? "FOLDER") === "FOLDER",
  );
  if (found) return found.id;
  const made = await icu<IcuFolder>(`/athlete/0/folders`, {
    method: "POST",
    body: JSON.stringify({ name: CIRMOLO_FOLDER, type: "FOLDER" }),
  });
  return made.id;
}

const workoutBody = (w: WorkoutEntry) => {
  const v = workoutSchema.parse(w);
  return { name: v.name, type: v.type, description: v.description };
};

export async function createWorkout(w: WorkoutEntry) {
  await icu(`/athlete/0/workouts`, {
    method: "POST",
    body: JSON.stringify({ ...workoutBody(w), folder_id: await cirmoloFolder() }),
  });
}

export async function updateWorkout(id: string, w: WorkoutEntry) {
  await icu(`/athlete/0/workouts/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify(workoutBody(w)),
  });
}

export async function deleteWorkout(id: string) {
  await icu(`/athlete/0/workouts/${idSchema.parse(id)}`, { method: "DELETE" });
}

/** How much the response may differ from our own reading before someone should look at it. */
const READ_BACK_TOLERANCE = 0.05;

/** How long intervals.icu understood a planned workout to be: null when its answer doesn't say. */
export function understoodSeconds(made: {
  workout_doc?: { duration?: unknown; steps?: unknown } | null;
  moving_time?: unknown;
}): number | null {
  const doc = made.workout_doc;
  if (typeof doc?.duration === "number" && doc.duration > 0) return doc.duration;
  if (Array.isArray(doc?.steps) && doc.steps.length === 0) return 0;
  return typeof made.moving_time === "number" ? made.moving_time : null;
}

/**
 * Whether intervals.icu read a workout's text as we do: what it understood is what Garmin and Zwift get. "unknown" means
 * there's nothing to compare, such as a text that's no workout for us or an answer that doesn't say.
 */
export function readBack(w: Pick<WorkoutEntry, "type" | "description">, understood: number | null) {
  const ours = parseWorkout(w.description, /run/i.test(w.type) ? "run" : "ride");
  if (understood == null || ours.unread.length || !ours.totalSeconds) return "unknown";
  const gap = Math.abs(understood - ours.totalSeconds) / ours.totalSeconds;
  return gap <= READ_BACK_TOLERANCE ? "same" : "different";
}

type MadeWorkout = {
  id: string | number;
  workout_doc?: { duration?: unknown; steps?: unknown } | null;
  moving_time?: unknown;
};

function warnIfMisread(w: WorkoutEntry, made: MadeWorkout) {
  if (readBack(w, understoodSeconds(made)) === "different")
    toast.warning(
      t(
        `intervals.icu read "${w.name}" differently: check its steps before riding it`,
        `intervals.icu ha letto "${w.name}" in modo diverso: controlla i blocchi prima di farla`,
      ),
    );
}

/** A workout on the calendar, changed in place: its id stays, and intervals.icu updates the devices from there. */
export async function replacePlanned(id: string, w: WorkoutEntry) {
  const made = await icu<MadeWorkout>(`/athlete/0/events/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify(workoutBody(w)),
  });
  warnIfMisread(w, made);
}

/** A workout on the calendar. intervals.icu reads the text, and works out its duration and load. */
export async function scheduleWorkout(w: WorkoutEntry, date: string): Promise<string> {
  const made = await icu<MadeWorkout>(`/athlete/0/events?upsertOnUid=false`, {
    method: "POST",
    body: JSON.stringify({
      ...workoutBody(w),
      category: "WORKOUT",
      start_date_local: `${day.parse(date)}T00:00:00`,
    }),
  });
  warnIfMisread(w, made);
  return String(made.id);
}

export const freeRideSchema = z.object({
  name: z.string().min(1).max(120),
  type: z.enum(["Ride", "Run"]),
  date: day,
  /** Only a note saved before durations existed has none, and only undoing its removal comes here without one. */
  seconds: z.number().int().min(60).max(86400).optional(),
  load: z.number().int().min(0).max(2000).optional(),
});
export type FreeRide = z.infer<typeof freeRideSchema>;

/** A ride or run of your own, as a workout with no text: its time counts, and there are no steps to follow. */
export async function planFreeRide(r: FreeRide): Promise<string> {
  const v = freeRideSchema.parse(r);
  const made = await icu<{ id: string | number }>(`/athlete/0/events?upsertOnUid=false`, {
    method: "POST",
    body: JSON.stringify({
      category: "WORKOUT",
      name: v.name,
      type: v.type,
      start_date_local: `${v.date}T00:00:00`,
      ...(v.seconds != null ? { moving_time: v.seconds } : {}),
      ...(v.load != null ? { icu_training_load: v.load } : {}),
    }),
  });
  return String(made.id);
}

/** Moves something planned to another day. */
export async function movePlanned(id: string, date: string) {
  await icu(`/athlete/0/events/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify({ start_date_local: `${day.parse(date)}T00:00:00` }),
  });
}

/** Replaces an activity's description on intervals.icu. */
/** How the activity felt, 1 strong … 5 weak; null clears it. */
export async function setActivityFeel(id: string, feel: number | null) {
  await icu(`/activity/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify({ feel: feel == null ? 0 : z.number().int().min(1).max(5).parse(feel) }),
  });
}

export async function setActivityDescription(id: string, description: string) {
  await icu(`/activity/${idSchema.parse(id)}`, {
    method: "PUT",
    body: JSON.stringify({ description: z.string().max(10000).parse(description) }),
  });
}

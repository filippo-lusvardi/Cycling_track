// Cirmolo's own store, for accounts without intervals.icu: the same functions as ../intervals.ts, backed by
// Firestore, with the numbers intervals.icu would compute worked out by ../metrics.ts.
//   users/{uid}/activities/{id}   Stored (ActivityDetail + power curve)
//   users/{uid}/wellness/{date}   what the athlete logged that day
//   users/{uid}/events/{id}       races, planned workouts, sick/injured days
//   users/{uid}/workouts/{id}     the workout library
//   users/{uid}/streams/{id}      the ride's 1 Hz streams, gzipped in ≤ 900 KB parts ({id}, {id}~1, …): packed by
//                                 ./streams-codec in field `z`; rides not converted yet are plain JSON in `gz`
import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  Bytes,
} from "firebase/firestore";
import { get as idbGet, set as idbSet } from "idb-keyval";
import { DUR, mmp } from "../analysis";
import { streamBuckets } from "../distribution";
import { briochesIn } from "../brioches";
import { monkeyIn } from "../monkey";
import { ratingIn } from "../plan/rating";
import { readProfile, saveProfile } from "../cloud";
import { auth, uid } from "../firebase";
import { db } from "../db";
import { t } from "../i18n";
import {
  OFF_KINDS,
  day,
  entrySchema,
  manualSchema,
  raceSchema,
  workoutSchema,
  type Activity,
  type ActivityDetail,
  type ManualActivity,
  type OffKind,
  type AthleteThresholds,
  type LibraryWorkout,
  type ThresholdPatch,
  type PlannedEvent,
  type WorkoutEntry,
  type CurveWhere,
  type PowerCurve,
  type RaceEntry,
  freeRideSchema,
  type FreeRide,
  type Range,
  type RideStreams,
  type RideZones,
  type Track,
  type Wellness,
  type WellnessEntry,
} from "../intervals";
import {
  bestCurve,
  bestCurveSetBy,
  estimateFtp,
  fitnessSeries,
  hrZoneTops,
  powerZoneTops,
  rideMetrics,
  type Thresholds,
} from "../metrics";
import type { RideRef } from "../segment-engine";
import { trackFromStreams } from "../segments";
import { GARMIN, readSetting, writeSetting } from "../settings";
import { emptyRide, type Stored } from "./ride";
import { decodeStreams, encodeStreams, sameStreams } from "./streams-codec";

export { emptyRide, type Origin, type Stored } from "./ride";
import { applyChanges, type RideDoc } from "./ride";
import {
  bestOfCurves,
  estimateThreshold,
  runMetrics,
  withRunThreshold,
  type RunSummary,
} from "../run-metrics";
import { isOutdoorActivity, isSport, type MainSport } from "../sport";
import { addDays, isoDate } from "../training";

const col = (name: "activities" | "wellness" | "events" | "streams" | "workouts") =>
  collection(db, "users", uid(), name);

// Every ride's summary, shared by all queries (fitness needs the whole history anyway). The list lives on the
// device; each refresh asks Firestore only for rides changed since the last one (each write stamps `updatedAt`
// with the server's clock, and a deleted ride leaves a marker), so a visit costs a handful of reads, not the
// whole history. Refreshed after a write here and every few minutes, so rides added on another device show up.
type Local = { rows: Stored[]; since: number };
const localKey = () => `native-rides:v1:${uid()}`;
let all: { at: number; rows: Promise<Stored[]> } | null = null;
let runTh: ReturnType<typeof readRunThresholds> | null = null;
export const forget = () => {
  all = null;
  runTh = null;
};

function allRides(): Promise<Stored[]> {
  if (!all || Date.now() - all.at > 5 * 60_000) {
    const rows = refresh();
    rows.then(compactOldStreamsSoon, () => (all = null));
    all = { at: Date.now(), rows };
  }
  return all.rows;
}

/** Ride documents as plain rides, and the newest server time among them. */
function read(docs: { data: () => Record<string, unknown> }[]) {
  let since = 0;
  const rows = docs.map((d) => {
    const { updatedAt, ...r } = d.data();
    if (updatedAt instanceof Timestamp) since = Math.max(since, updatedAt.toMillis());
    return r as RideDoc;
  });
  return { rows, since };
}

/** Give up on the network after a few seconds and show what the device has (a slow or flaky connection). */
const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), ms))]);

async function refresh(): Promise<Stored[]> {
  const key = localKey();
  const local = await idbGet<Local>(key).catch(() => undefined);
  if (!local) {
    // First time on this device: the whole list once.
    const got = read((await getDocs(col("activities"))).docs);
    const rows = applyChanges([], got.rows);
    await idbSet(key, { rows, since: got.since } satisfies Local).catch(() => {});
    return rows;
  }
  if (!navigator.onLine) return local.rows;
  try {
    // ≥, not >: two writes in the same millisecond mustn't be skipped (the newest is just read again).
    const q = query(col("activities"), where("updatedAt", ">=", Timestamp.fromMillis(local.since)));
    const got = read((await withTimeout(getDocsFromServer(q), 5000)).docs);
    const rows = applyChanges(local.rows, got.rows);
    await idbSet(key, { rows, since: Math.max(local.since, got.since) } satisfies Local).catch(
      () => {},
    );
    return rows;
  } catch {
    return local.rows;
  }
}

/** Write a whole ride, stamped so other devices' next refresh picks it up. */
const putRide = (r: Stored) =>
  setDoc(doc(col("activities"), r.id), {
    ...JSON.parse(JSON.stringify(r)),
    updatedAt: serverTimestamp(),
  });

const dayOf = (a: { start_date_local: string }) => a.start_date_local.slice(0, 10);
const inRange = (d: string, r: Range) => d >= r.oldest && d <= r.newest;

function toDetail(s: Stored): ActivityDetail {
  const { curve: _c, origin: _o, outdoor: _d, hasStreams: _h, totals: _t, parser: _p, ...a } = s;
  return {
    ...a,
    brioches: briochesIn(a.description),
    monkey: monkeyIn(a.description),
    planRating: ratingIn(a.description),
  };
}

function toActivity(s: Stored): Activity {
  const {
    description: _d,
    icu_ftp: _f,
    max_speed: _m,
    average_cadence: _a,
    icu_intervals: _i,
    ...a
  } = toDetail(s);
  return a;
}

// --- Athlete and zones ---

export async function getAthlete() {
  const p = await readProfile();
  return { id: uid(), name: p.name ?? auth.currentUser?.email ?? "", weight: p.weight ?? null };
}

/** FTP and threshold heart rate from Settings; without an FTP, the estimate from the last 42 days' best efforts. */
export async function thresholds(): Promise<Thresholds> {
  const p = await readProfile();
  let ftp = p.ftp ?? null;
  if (!ftp) {
    const since = addDays(isoDate(new Date()), -42);
    ftp = estimateFtp(
      bestCurve(
        (await allRides())
          .filter((a) => isSport(a, "ride") && dayOf(a) >= since)
          .map((a) => a.curve),
      ),
    );
  }
  return {
    ftp,
    lthr: p.lthr ?? (p.maxHr ? Math.round(p.maxHr * 0.9) : null),
    powerPct: p.zoneTops?.power,
    hrPct: p.zoneTops?.hr,
  };
}

/** FTP is a cycling number: a run's power (or a rowing erg's) must not be measured against it. */
const thresholdsFor = (
  a: { type: string | null; trainer?: boolean },
  th: Thresholds,
): Thresholds => (isSport(a, "ride") ? th : { ...th, ftp: null });

/** A run's thresholds: running heart rate if set (it usually sits above the cycling one), and threshold pace. */
function runThresholds() {
  // Once per batch, not once per run: each look at the profile is a Firestore read.
  return (runTh ??= readRunThresholds().catch((e) => {
    runTh = null;
    throw e;
  }));
}

async function readRunThresholds() {
  const p = await readProfile();
  const since = addDays(isoDate(new Date()), -90);
  const summaries = (await allRides())
    .filter((a) => isSport(a, "run") && dayOf(a) >= since && a.run)
    .map((a) => a.run!.gapCurve);
  return {
    thresholdSpeed: p.runThreshold ?? estimateThreshold(bestOfCurves(summaries))?.speed ?? null,
    lthr:
      p.runLthr ??
      (p.runMaxHr ? Math.round(p.runMaxHr * 0.9) : null) ??
      p.lthr ??
      (p.maxHr ? Math.round(p.maxHr * 0.9) : null),
    hrPct: p.zoneTops?.runHr ?? (p.runLthr || p.runMaxHr ? null : p.zoneTops?.hr),
    pacePct: p.zoneTops?.pace,
  };
}

export async function getRideZones(sport: MainSport = "ride"): Promise<RideZones> {
  if (sport === "run") {
    const run = await runThresholds();
    return { ftp: null, power: [], hr: hrZoneTops(run.lthr, run.hrPct) };
  }
  const th = await thresholds();
  return {
    ftp: th.ftp,
    power: powerZoneTops(th.ftp, th.powerPct),
    hr: hrZoneTops(th.lthr, th.hrPct),
  };
}

// --- Activities ---

export async function getActivities(range: Range): Promise<Activity[]> {
  const rides = await allRides();
  if (rides.some((a) => a.garmin) && !readSetting<boolean>(GARMIN)) writeSetting(GARMIN, true);
  return rides
    .filter((a) => inRange(dayOf(a), range))
    .map(toActivity)
    .sort((a, b) => b.start_date_local.localeCompare(a.start_date_local));
}

export async function getActivity(id: string): Promise<ActivityDetail> {
  const ride = (await allRides()).find((a) => a.id === id);
  if (!ride) throw new Error(t("Activity not found", "Attività non trovata"));
  return toDetail(ride);
}

export async function setActivityFeel(id: string, feel: number | null) {
  await updateDoc(doc(col("activities"), id), { feel, updatedAt: serverTimestamp() });
  forget();
}

export async function setActivityDescription(id: string, description: string) {
  await updateDoc(doc(col("activities"), id), { description, updatedAt: serverTimestamp() });
  forget();
}

export async function createManualActivity(input: ManualActivity) {
  const d = manualSchema.parse(input);
  const id = `manual-${Date.now()}`;
  await putRide({
    ...emptyRide(id, d.name, d.type, `${d.date}T${d.time ?? "09:00"}:00`),
    moving_time: d.minutes * 60,
    distance: d.distanceKm ? d.distanceKm * 1000 : null,
    icu_training_load: d.load ?? null,
    origin: "manual",
  });
  forget();
  return { ok: true as const, id: id as string | null };
}

/**
 * Store a ride from its 1 Hz streams: numbers from ../metrics, summary and streams to Firestore.
 * `base` carries what the file knows (name, type, start, device, laps).
 */
export async function saveRide(base: Stored, streams: RideStreams) {
  const m = isSport(base, "run")
    ? runMetrics(streams, await runThresholds(), base.totals)
    : rideMetrics(streams, thresholdsFor(base, await thresholds()), base.totals);
  const ride: Stored = {
    ...base,
    ...m,
    hasStreams: true,
    outdoor: isOutdoorActivity(base) && streams.lat.length > 0 && m.distance > 3000,
  };
  await saveStreams(base.id, streams);
  await putRide(ride);
  forget();
  return ride;
}

export const storedRide = async (id: string) => (await allRides()).find((a) => a.id === id);

/** Removed, leaving a marker so other devices drop it too (a new upload of the same file replaces the marker). */
export async function deleteRide(id: string) {
  await setDoc(doc(col("activities"), id), { id, deleted: true, updatedAt: serverTimestamp() });
  await deleteStreams(id);
  forget();
}

export const deleteActivity = deleteRide;

// --- Streams ---

// Firestore documents hold at most 1 MiB, so a long ride's compressed streams are split over a few.
const PART = 900_000;
const partId = (id: string, i: number) => (i ? `${id}~${i}` : id);

async function gzip(text: string) {
  const s = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function gunzip(bytes: ArrayBuffer) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(s).text();
}

async function saveStreams(id: string, s: RideStreams) {
  const z = await gzip(JSON.stringify(encodeStreams(s)));
  const parts = Math.max(1, Math.ceil(z.length / PART));
  for (let i = 0; i < parts; i++)
    await setDoc(doc(col("streams"), partId(id, i)), {
      ...(i ? {} : { parts }),
      z: Bytes.fromUint8Array(z.subarray(i * PART, (i + 1) * PART)),
    });
}

type StreamDoc = { get: (field: string) => unknown };

/** A ride's streams as stored, in whichever format: the first document decides, and the other parts share it. */
async function readStreams(id: string, first: StreamDoc): Promise<RideStreams> {
  const field = first.get("z") ? "z" : "gz";
  const parts = (first.get("parts") as number) ?? 1;
  const chunks = [(first.get(field) as Bytes).toUint8Array()];
  for (let i = 1; i < parts; i++)
    chunks.push(
      ((await getDoc(doc(col("streams"), partId(id, i)))).get(field) as Bytes).toUint8Array(),
    );
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  const s = JSON.parse(await gunzip(all.buffer)) as RideStreams;
  return field === "z" ? decodeStreams(s) : s;
}

async function downloadStreams(id: string): Promise<RideStreams> {
  const first = await getDoc(doc(col("streams"), id));
  if (!first.exists()) throw new Error(`No streams for ${id}`);
  return readStreams(id, first);
}

/** Rides converted per app visit, so a long history spreads over a few and stays well inside the daily quota. */
const COMPACT_BATCH = 200;
let compacting = false;

/** Give the app time to settle first: this is background work. */
function compactOldStreamsSoon(rides: Stored[]) {
  if (compacting) return;
  compacting = true;
  setTimeout(() => {
    void compactOldStreams(rides)
      .catch((e) => console.warn("Ride streams not converted", e))
      .finally(() => (compacting = false));
  }, 30_000);
}

/**
 * Rewrites rides stored in the old, bigger format, a batch per visit. Safe to repeat or run on two devices at once.
 * A ride is replaced only if it reads back the same, and any that can't be stays readable in the old format.
 */
async function compactOldStreams(rides: Stored[]) {
  const me = uid();
  const key = `native-streams-compact:v1:${me}`;
  const done = new Set((await idbGet<string[]>(key).catch(() => undefined)) ?? []);
  const todo = rides.filter((r) => r.hasStreams && !done.has(r.id)).slice(0, COMPACT_BATCH);
  for (const r of todo) {
    if (!navigator.onLine || auth.currentUser?.uid !== me) break;
    await compactStreams(r.id);
    done.add(r.id);
    await idbSet(key, [...done]).catch(() => {});
    await new Promise((go) => setTimeout(go, 250));
  }
}

async function compactStreams(id: string) {
  const head = doc(col("streams"), id);
  const first = await getDocFromServer(head);
  if (!first.exists() || first.get("z")) return;
  const s = await readStreams(id, first);
  const packed = encodeStreams(s);
  if (!sameStreams(s, decodeStreams(packed))) return;
  const z = await gzip(JSON.stringify(packed));
  // One document, written in one go, so a ride is never half converted. Only a ride of many days wouldn't fit.
  if (z.length > PART) return;
  await setDoc(head, { parts: 1, z: Bytes.fromUint8Array(z) });
  const parts = (first.get("parts") as number) ?? 1;
  for (let i = 1; i < parts; i++) await deleteDoc(doc(col("streams"), partId(id, i)));
}

async function deleteStreams(id: string) {
  const first = await getDoc(doc(col("streams"), id)).catch(() => null);
  const parts = (first?.get("parts") as number | undefined) ?? 1;
  for (let i = 0; i < parts; i++) await deleteDoc(doc(col("streams"), partId(id, i)));
}

const NO_STREAMS: RideStreams = {
  time: [],
  distance: [],
  altitude: [],
  watts: [],
  heartrate: [],
  cadence: [],
  lat: [],
  lng: [],
};

export async function getStreams(id: string): Promise<RideStreams> {
  const ride = (await allRides()).find((a) => a.id === id);
  // By parser version, so a ride re-parsed on another device isn't served from this one's old copy.
  const key = `streams:native:${id}${ride?.parser ? `:${ride.parser}` : ""}`;
  const hit = await idbGet<RideStreams>(key).catch(() => undefined);
  if (hit) return hit;
  if (!ride?.hasStreams) return NO_STREAMS;
  const s = await downloadStreams(id);
  idbSet(key, s).catch(() => {});
  return s;
}

export const getRideWatts = async (id: string) => (await getStreams(id)).watts;

export async function listOutdoorRides(from: string, to: string): Promise<RideRef[]> {
  return (
    (await allRides())
      // Runs by their type: those stored before running was a main sport were never marked outdoor.
      .filter(
        (a) =>
          a.hasStreams &&
          (a.outdoor || (isSport(a, "run") && isOutdoorActivity(a) && (a.distance ?? 0) > 3000)) &&
          inRange(dayOf(a), { oldest: from, newest: to }),
      )
      .map((a) => ({
        id: a.id,
        name: a.name,
        date: a.start_date_local,
        ...(isSport(a, "run") ? { sport: "run" as const } : {}),
      }))
  );
}

export async function downloadRideTrack(r: RideRef): Promise<Track | null> {
  const s = await downloadStreams(r.id);
  return s.lat.length ? trackFromStreams(r, s) : null;
}

// --- Power curves and fitness ---

export async function getPowerCurves(where: CurveWhere = "all"): Promise<PowerCurve[]> {
  const rides = (await allRides()).filter(
    (a) =>
      isSport(a, "ride") && (where === "all" || isOutdoorActivity(a) === (where === "outdoor")),
  );
  const today = isoDate(new Date());
  const curve = (days: number) => {
    const since = addDays(today, -days);
    return bestCurve(rides.filter((a) => dayOf(a) >= since).map((a) => a.curve)).map((w) => w ?? 0);
  };
  return [
    { id: "42d", label: t("Last 42 days", "Ultimi 42 giorni"), secs: DUR, watts: curve(42) },
    { id: "1y", label: t("Last year", "Ultimo anno"), secs: DUR, watts: curve(365) },
    {
      id: "all",
      label: t("All time", "Di sempre"),
      secs: DUR,
      watts: bestCurve(rides.map((a) => a.curve)).map((w) => w ?? 0),
      // Oldest first, so on a tie the record stays where it was.
      activityIds: bestCurveSetBy([...rides].sort((a, b) => dayOf(a).localeCompare(dayOf(b)))),
    },
  ];
}

export async function getPowerCurveRange(from: string, to: string): Promise<PowerCurve | null> {
  const rides = (await allRides()).filter(
    (a) => isSport(a, "ride") && dayOf(a) >= day.parse(from) && dayOf(a) <= day.parse(to),
  );
  return {
    id: `r.${from}.${to}`,
    label: `${from} – ${to}`,
    secs: DUR,
    watts: bestCurve(rides.map((a) => a.curve)).map((w) => w ?? 0),
  };
}

export async function getHistograms(id: string) {
  const s = await getStreams(id);
  return { power: streamBuckets(s.watts, "power"), hr: streamBuckets(s.heartrate, "hr") };
}

/** Heart-rate curves need each ride's streams, stored apart, so only the latest are read. */
const HR_CURVE_ACTIVITIES = 60;

async function hrCurveOf(rides: Stored[]): Promise<{ watts: number[]; capped?: number }> {
  const newest = [...rides].sort((a, b) => dayOf(b).localeCompare(dayOf(a)));
  const read = newest.slice(0, HR_CURVE_ACTIVITIES);
  const curves: (number | null)[][] = [];
  for (const a of read) if (a.hasStreams) curves.push(mmp((await getStreams(a.id)).heartrate, DUR));
  return {
    watts: bestCurve(curves).map((w) => w ?? 0),
    ...(newest.length > read.length ? { capped: read.length } : {}),
  };
}

export async function getHrCurves(sport: MainSport = "ride"): Promise<PowerCurve[]> {
  const rides = (await allRides()).filter((a) => isSport(a, sport));
  const today = isoDate(new Date());
  const within = (days: number) => rides.filter((a) => dayOf(a) >= addDays(today, -days));
  return Promise.all(
    (
      [
        ["42d", t("Last 42 days", "Ultimi 42 giorni"), within(42)],
        ["1y", t("Last year", "Ultimo anno"), within(365)],
        ["all", t("All time", "Di sempre"), rides],
      ] as const
    ).map(async ([id, label, list]) => ({ id, label, secs: DUR, ...(await hrCurveOf([...list])) })),
  );
}

export async function getHrCurveRange(
  from: string,
  to: string,
  sport: MainSport = "ride",
): Promise<PowerCurve | null> {
  const rides = (await allRides()).filter(
    (a) => isSport(a, sport) && dayOf(a) >= day.parse(from) && dayOf(a) <= day.parse(to),
  );
  return {
    id: `r.${from}.${to}`,
    label: `${from} – ${to}`,
    secs: DUR,
    ...(await hrCurveOf(rides)),
  };
}

type Entry = Partial<Omit<Wellness, "id">> & { date: string };

export async function getWellness(range: Range): Promise<Wellness[]> {
  const [rides, snap] = await Promise.all([
    allRides(),
    getDocs(
      query(col("wellness"), where("date", ">=", range.oldest), where("date", "<=", range.newest)),
    ),
  ]);
  const entries = new Map(snap.docs.map((d) => [d.id, d.data() as Entry]));
  const loads = new Map<string, number>();
  for (const a of rides)
    loads.set(dayOf(a), (loads.get(dayOf(a)) ?? 0) + (a.icu_training_load ?? 0));
  const fit = fitnessSeries(loads, range.oldest, range.newest);
  // eFTP day by day from the best efforts of the 42 days up to it.
  const withCurve = rides
    .filter((a) => isSport(a, "ride") && a.curve.length)
    .sort((a, b) => dayOf(a).localeCompare(dayOf(b)));
  const out: Wellness[] = [];
  for (let d = range.oldest; d <= range.newest; d = addDays(d, 1)) {
    const e = entries.get(d);
    const f = fit.get(d);
    const since = addDays(d, -41);
    const window = withCurve.filter((a) => dayOf(a) >= since && dayOf(a) <= d);
    out.push({
      id: d,
      ctl: f?.ctl ?? null,
      atl: f?.atl ?? null,
      rampRate: f?.rampRate ?? null,
      weight: e?.weight ?? null,
      bodyFat: e?.bodyFat ?? null,
      hrv: e?.hrv ?? null,
      sleepSecs: e?.sleepSecs ?? null,
      sleepQuality: e?.sleepQuality ?? null,
      soreness: e?.soreness ?? null,
      fatigue: e?.fatigue ?? null,
      stress: e?.stress ?? null,
      mood: e?.mood ?? null,
      motivation: e?.motivation ?? null,
      eftp: window.length ? estimateFtp(bestCurve(window.map((a) => a.curve))) : null,
      wPrime: null,
      pMax: null,
      comments: e?.comments ?? null,
    });
  }
  return out;
}

export async function saveWellnessEntry(entry: WellnessEntry) {
  const { date, ...fields } = entrySchema.parse(entry);
  const patch: Record<string, unknown> = { date };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === "") continue;
    patch[k] = v === null ? deleteField() : v;
  }
  await setDoc(doc(col("wellness"), date), patch, { merge: true });
  return { ok: true as const };
}

// --- Calendar ---

export async function getEvents(range: Range): Promise<PlannedEvent[]> {
  const snap = await getDocs(query(col("events"), where("date", "<=", range.newest)));
  return snap.docs
    .map((d) => ({ ...(d.data() as Omit<PlannedEvent, "id">), id: d.id }))
    .filter((e) => (e.end ?? e.date) >= range.oldest);
}

export const getOffEvents = async (range: Range) =>
  (await getEvents(range)).filter((e) => (OFF_KINDS as string[]).includes(e.category));

const event = (
  p: Partial<PlannedEvent> & { date: string; category: string },
): Omit<PlannedEvent, "id"> => ({
  end: null,
  type: null,
  name: null,
  description: null,
  moving_time: null,
  icu_training_load: null,
  ...p,
});

export async function createOffEvent(kind: OffKind, start: string, last: string) {
  day.parse(start);
  day.parse(last);
  await addDoc(
    col("events"),
    event({
      date: start,
      end: last > start ? last : null,
      category: kind,
      name: kind === "SICK" ? "Sick" : "Injured",
    }),
  );
}

export async function updateOffEvent(id: string, start: string, last: string) {
  day.parse(start);
  day.parse(last);
  await updateDoc(doc(col("events"), id), { date: start, end: last > start ? last : null });
}

export const deleteEvent = (id: string) => deleteDoc(doc(col("events"), id));

const race = (r: RaceEntry) => {
  const v = raceSchema.parse(r);
  return event({
    date: v.date,
    category: `RACE_${v.priority}`,
    name: v.name,
    type: v.type,
    description: v.description,
  });
};

export async function createRace(r: RaceEntry) {
  await addDoc(col("events"), race(r));
}

export async function updateRace(id: string, r: RaceEntry) {
  await setDoc(doc(col("events"), id), race(r));
}

export async function getThresholds(sport: MainSport): Promise<AthleteThresholds> {
  const p = await readProfile();
  return sport === "run"
    ? {
        exists: true,
        paceSynced: true,
        ftp: null,
        lthr: p.runLthr ?? null,
        maxHr: p.runMaxHr ?? null,
        pace: p.runThreshold ?? null,
      }
    : {
        exists: true,
        paceSynced: true,
        ftp: p.ftp ?? null,
        lthr: p.lthr ?? null,
        maxHr: p.maxHr ?? null,
        pace: null,
      };
}

export async function saveThresholds(sport: MainSport, patch: ThresholdPatch) {
  await saveProfile(
    sport === "run"
      ? {
          ...(patch.lthr !== undefined ? { runLthr: patch.lthr } : {}),
          ...(patch.maxHr !== undefined ? { runMaxHr: patch.maxHr } : {}),
          ...(patch.pace !== undefined ? { runThreshold: patch.pace } : {}),
        }
      : {
          ...(patch.ftp !== undefined ? { ftp: patch.ftp } : {}),
          ...(patch.lthr !== undefined ? { lthr: patch.lthr } : {}),
          ...(patch.maxHr !== undefined ? { maxHr: patch.maxHr } : {}),
        },
  );
  runTh = null;
}

export async function getWorkouts(): Promise<LibraryWorkout[]> {
  const snap = await getDocs(col("workouts"));
  return snap.docs.map((d) => ({ ...(d.data() as Omit<LibraryWorkout, "id">), id: d.id }));
}

const workoutDoc = (w: WorkoutEntry): Omit<LibraryWorkout, "id"> => {
  const v = workoutSchema.parse(w);
  return {
    name: v.name,
    type: v.type,
    description: v.description,
    moving_time: v.moving_time ?? null,
    icu_training_load: v.icu_training_load ?? null,
    folder: null,
  };
};

export async function createWorkout(w: WorkoutEntry) {
  await addDoc(col("workouts"), workoutDoc(w));
}

export async function updateWorkout(id: string, w: WorkoutEntry) {
  await setDoc(doc(col("workouts"), id), workoutDoc(w));
}

export const deleteWorkout = (id: string) => deleteDoc(doc(col("workouts"), id));

export async function scheduleWorkout(w: WorkoutEntry, date: string): Promise<string> {
  const { folder: _, ...v } = workoutDoc(w);
  const made = await addDoc(
    col("events"),
    event({ ...v, date: day.parse(date), category: "WORKOUT" }),
  );
  return made.id;
}

export async function planFreeRide(r: FreeRide): Promise<string> {
  const v = freeRideSchema.parse(r);
  const made = await addDoc(
    col("events"),
    event({
      date: v.date,
      category: "WORKOUT",
      type: v.type,
      name: v.name,
      moving_time: v.seconds ?? null,
      icu_training_load: v.load ?? null,
    }),
  );
  return made.id;
}

export async function replacePlanned(id: string, w: WorkoutEntry) {
  const { folder: _, ...v } = workoutDoc(w);
  await updateDoc(doc(col("events"), id), v);
}

export async function createNote(name: string, description: string, date: string): Promise<string> {
  const made = await addDoc(
    col("events"),
    event({ date: day.parse(date), category: "NOTE", name, description }),
  );
  return made.id;
}

export const updateNote = (id: string, description: string, date: string) =>
  updateDoc(doc(col("events"), id), { description, date: day.parse(date) });

export async function movePlanned(id: string, date: string) {
  await updateDoc(doc(col("events"), id), { date: day.parse(date) });
}

/**
 * What a run's streams give. Runs stored before running was a main sport have none: their streams are read once (one
 * Firestore read) and the result stays with the run, along with a load if it had none.
 */
export async function getRunSummary(id: string): Promise<RunSummary | null> {
  const a = (await allRides()).find((r) => r.id === id);
  if (!a?.hasStreams) return null;
  if (a.run) return a.run;
  const m = runMetrics(await downloadStreams(id), await runThresholds(), a.totals);
  // Not awaited: offline, the write waits in Firestore's queue for the connection.
  void putRide({ ...a, ...m }).catch((e) => console.warn("Run summary not saved", e));
  Object.assign(a, m);
  return m.run;
}

/** Load for runs still without one, now that enough runs are summarised to know the threshold pace. No stream reads. */
export async function fillRunLoads(): Promise<void> {
  const { thresholdSpeed, pacePct } = await runThresholds();
  if (!thresholdSpeed) return;
  let changed = false;
  for (const a of await allRides()) {
    if (!isSport(a, "run") || a.icu_training_load != null || !a.run) continue;
    const next = withRunThreshold(a, a.run, thresholdSpeed, pacePct);
    if (next === a) continue;
    void putRide(next).catch((e) => console.warn("Run load not saved", e));
    Object.assign(a, next);
    changed = true;
  }
  if (changed) runTh = null;
}

/** Recompute every stored ride's numbers (after FTP or threshold heart rate changed in Settings). */
export async function recomputeRides(onProgress?: (done: number, total: number) => void) {
  const [th, runTh] = await Promise.all([thresholds(), runThresholds()]);
  const rides = (await allRides()).filter((a) => a.hasStreams);
  for (const [i, a] of rides.entries()) {
    const s = await downloadStreams(a.id);
    const m = isSport(a, "run")
      ? runMetrics(s, runTh, a.totals)
      : rideMetrics(s, thresholdsFor(a, th), a.totals);
    await putRide({ ...a, ...m });
    onProgress?.(i + 1, rides.length);
  }
  forget();
}

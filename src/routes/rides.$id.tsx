import {
  createFileRoute,
  Link,
  useCanGoBack,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { parseISO } from "date-fns";
import { ArrowLeft, ChevronDown, Minus, Plus, Star, Trophy } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { CAT_COLOR, ElevationProfile } from "@/components/ElevationProfile";
import { RideCharts } from "@/components/RideCharts";
import { RideVisibility } from "@/components/forest/RideVisibility";
import { RideGear } from "@/components/gear/RideGear";
import { RouteMap, type MapLine, type MapPin } from "@/components/RouteMap";
import { RunSplits } from "@/components/RunSplits";
import { Panel, StatCard } from "@/components/StatCard";
import { WorkoutBlocks } from "@/components/WorkoutBlocks";
import { RideDistribution } from "@/components/Distribution";
import type { DistMetric } from "@/lib/distribution";
import { ZoneBar } from "@/components/ZoneBar";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Slider } from "@/components/ui/slider";
import { useSegmentNames } from "@/hooks/use-segment-names";
import { useSegmentLibrary } from "@/hooks/use-segments";
import { curveFit, decoupling } from "@/lib/analysis";
import { detectClimbs } from "@/lib/climbs";
import { briochesIn, withBrioches, withoutBrioches } from "@/lib/brioches";
import { monkeyIn, withMonkey, withoutMonkey } from "@/lib/monkey";
import { Switch } from "@/components/ui/switch";
import { PlanRating } from "@/components/PlanRating";
import { PlanCompare } from "@/components/PlanVsRide";
import { withoutRating } from "@/lib/plan/rating";
import { BRIOCHE_G, rideFuel, runKcal } from "@/lib/fuel";
import type { ActivityDetail, RideStreams } from "@/lib/intervals";
import { LayoutEditor, Sections, TuneButton } from "@/components/layout/Customizable";
import { useLayout } from "@/hooks/use-layout";
import {
  activityLayoutKind,
  activitySections,
  setNumberHidden,
  sportLayoutKind,
} from "@/lib/layouts";
import { FEEL_LABEL } from "@/lib/felt";
import {
  deleteActivity,
  getRunSummary,
  setActivityDescription,
  setActivityFeel,
  sourceKind,
} from "@/lib/source";
import {
  activityQuery,
  athleteQuery,
  powerCurvesQuery,
  streamsQuery,
  wellnessRangeQuery,
} from "@/lib/queries";
import { segmentEngine } from "@/lib/segment-app";
import { attemptsIn, cellOf, mayPass } from "@/lib/segment-index";
import { formatPace, paceLabel, stepsPerMinute } from "@/lib/pace";
import { paceZones, RUN_ZONE_NAMES, runSummary } from "@/lib/run-metrics";
import { zoneTops } from "@/lib/settings";
import { isOutdoorActivity, isSport, knownRunThreshold, sportOfActivity } from "@/lib/sport";
import {
  findAttempts,
  isClimbOnTrack,
  segmentFromRange,
  segmentSummary,
  trackFromStreams,
} from "@/lib/segments";
import { addDays, formatClock, formatDuration, formatKm, weightFor } from "@/lib/training";
import { cn } from "@/lib/utils";
import { activityKind, KINDS } from "@/lib/activity-kind";
import { format, t } from "@/lib/i18n";

export const Route = createFileRoute("/rides/$id")({
  validateSearch: (
    s: Record<string, unknown>,
  ): { delete?: boolean; focus?: "distribution"; metric?: DistMetric } => ({
    ...(s["delete"] === "1" || s["delete"] === 1 || s["delete"] === true ? { delete: true } : {}),
    ...(s["focus"] === "distribution" ? { focus: "distribution" as const } : {}),
    ...(s["metric"] === "power" || s["metric"] === "hr" ? { metric: s["metric"] } : {}),
  }),
  loader: ({ context, params }) => context.queryClient.ensureQueryData(activityQuery(params.id)),
  component: RideDetail,
});

const r = (n: number | null | undefined, suffix = "") =>
  n != null ? `${Math.round(n)}${suffix}` : "–";

function RideDetail() {
  const { id } = Route.useParams();
  const asked = Route.useSearch();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const { data: a } = useSuspenseQuery(activityQuery(id));
  const { data: streams } = useQuery(streamsQuery(id));
  // CP and W′ from the last 42 days' curve, for the W′ balance chart.
  const { data: curves } = useQuery(powerCurvesQuery());
  const cp = useMemo(() => curveFit(curves?.find((c) => c.id.includes("42"))), [curves]);
  const date = a.start_date_local.slice(0, 10);
  const { data: wellness } = useQuery({
    ...wellnessRangeQuery({ oldest: addDays(date, -3), newest: date }),
    enabled: !!date,
  });
  const { data: athlete } = useQuery(athleteQuery());
  // The ride day's weigh-in, else the 3 days before, else the intervals.icu profile weight.
  const weight = wellness
    ? weightFor(wellness, date, athlete?.weight ?? null)
    : (athlete?.weight ?? null);
  const intervals = (a.icu_intervals ?? []).filter((i) => i.type === "WORK" || i.label);
  // Collapsed by default: long and only occasionally needed.
  const kind = activityLayoutKind(a);
  const sport = sportLayoutKind(a);
  const defs = useMemo(() => activitySections(sport), [sport]);
  const layout = useLayout(kind, defs, sport);
  const [editing, setEditing] = useState(false);
  // Choosing a work opens the charts for now, without changing how the page is arranged.
  const [chartsNow, setChartsNow] = useState(false);
  // The selected work: the map, elevation and charts all show just that stretch.
  const [workId, setWorkId] = useState<number | null>(null);
  const work = useMemo(() => workOf(a, streams, workId), [a, streams, workId]);
  const segments = useRideSegments(a, streams);
  // A segment's row pointed at: the map shows it, wherever the two sections are placed.
  const [segHover, setSegHover] = useState<number | null>(null);
  const select = (id: number | null, from: "blocks" | "list") => {
    setWorkId(id);
    if (id == null) return;
    setChartsNow(true);
    // From the list at the bottom, bring the map up into view to show the work.
    if (from === "list")
      document.getElementById("ride-map")?.scrollIntoView({ behavior: "smooth" });
  };
  const isRun = isSport(a, "run");
  // A run's own numbers: pace zones, grade-adjusted pace.
  const run = useMemo(() => (isRun && streams ? runSummary(streams) : null), [isRun, streams]);
  const runThreshold = isRun ? knownRunThreshold() : null;
  const runZones = run && runThreshold ? paceZones(run, runThreshold, zoneTops().pace) : null;
  const decouple = isRun
    ? (a.decoupling ?? run?.drift ?? null)
    : (a.decoupling ?? (streams ? decoupling(streams.watts, streams.heartrate) : null));
  const np = a.icu_weighted_avg_watts;
  const statCards: Record<string, ReactNode> = {
    distance: <StatCard label={t("Distance", "Distanza")} value={formatKm(a.distance)} />,
    time: (
      <StatCard
        label={t("Moving time", "Tempo in movimento")}
        value={formatDuration(a.moving_time)}
      />
    ),
    elevation: (
      <StatCard label={t("Elevation", "Dislivello")} value={r(a.total_elevation_gain)} unit="m" />
    ),
    load: <StatCard label={t("Load", "Carico")} value={r(a.icu_training_load)} tone="fitness" />,
    pace: (
      <StatCard
        label={t("Avg pace", "Passo medio")}
        value={formatPace(a.average_speed)}
        unit="/km"
      />
    ),
    gap: (
      <StatCard
        label={t("GAP", "GAP")}
        value={formatPace(run?.gap)}
        unit="/km"
        hint={t("grade-adjusted pace", "passo corretto per pendenza")}
      />
    ),
    power: (
      <StatCard label={t("Avg power", "Potenza media")} value={r(a.icu_average_watts)} unit="W" />
    ),
    np: (
      <StatCard
        label={t("Norm. power", "Potenza norm.")}
        value={r(np)}
        unit="W"
        hint={
          [a.icu_ftp && `FTP ${a.icu_ftp}W`, np && weight && `${(np / weight).toFixed(2)} W/kg`]
            .filter(Boolean)
            .join(" · ") || undefined
        }
      />
    ),
    intensity: (
      <StatCard
        label={t("Intensity", "Intensità")}
        value={a.icu_intensity != null ? `${Math.round(a.icu_intensity)}%` : "–"}
        tone="form"
      />
    ),
    hr: (
      <StatCard
        label={t("Avg / max HR", "FC media / max")}
        value={`${r(a.average_heartrate)} / ${r(a.max_heartrate)}`}
        unit="bpm"
        tone="fatigue"
      />
    ),
    ngp: (
      <StatCard
        label={t("Normalized GAP", "GAP normalizzato")}
        value={formatPace(run?.ngp)}
        unit="/km"
        hint={
          run?.ngp && runThreshold
            ? t(`threshold ${formatPace(runThreshold)}`, `soglia ${formatPace(runThreshold)}`)
            : undefined
        }
      />
    ),
    speed: (
      <StatCard
        label={t("Avg speed", "Velocità media")}
        value={a.average_speed ? (a.average_speed * 3.6).toFixed(1) : "–"}
        unit="km/h"
      />
    ),
    cadence: isRun ? (
      <StatCard
        label={t("Cadence", "Cadenza")}
        value={r(stepsPerMinute(a.average_cadence))}
        unit={t("steps/min", "passi/min")}
      />
    ) : (
      <StatCard label={t("Cadence", "Cadenza")} value={r(a.average_cadence)} unit="rpm" />
    ),
    decoupling: (
      <StatCard
        label={t("Decoupling", "Decoupling")}
        value={decouple != null ? decouple.toFixed(1) : "–"}
        unit="%"
        hint={
          decouple != null
            ? decouple < 5
              ? isRun
                ? t("Pa:HR steady (< 5%)", "Pa:HR stabile (< 5%)")
                : t("Pw:HR steady (< 5%)", "Pw:HR stabile (< 5%)")
              : isRun
                ? t("High decoupling vs pace", "Decoupling alto rispetto al passo")
                : t("High decoupling vs power", "Decoupling alto rispetto alla potenza")
            : undefined
        }
      />
    ),
    calories: <StatCard label={t("Calories", "Calorie")} value={r(a.calories)} unit="kcal" />,
  };

  return (
    <div className="space-y-6">
      {canGoBack ? (
        <button
          onClick={() => router.history.back()}
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> {t("Back", "Indietro")}
        </button>
      ) : (
        <Link
          to="/rides"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> {t("Activities", "Attività")}
        </Link>
      )}
      <div>
        <div className="eyebrow">
          {a.start_date_local
            ? format(parseISO(a.start_date_local), "EEEE d MMMM yyyy · HH:mm")
            : ""}{" "}
          · {activityKind(a) === "other" ? a.type : KINDS[activityKind(a)].label}
        </div>
        <h1 className="on-sky text-3xl font-bold tracking-tight">
          {a.name ?? t("Activity", "Attività")}
        </h1>
        {a.garmin && <p className="mt-1 text-sm text-muted-foreground">{a.garmin}</p>}
        <RideGear a={a} />
        {withoutRating(withoutBrioches(withoutMonkey(a.description))) && (
          <p className="mt-2 whitespace-pre-line text-sm text-muted-foreground">
            {withoutRating(withoutBrioches(withoutMonkey(a.description)))}
          </p>
        )}
      </div>
      {editing ? (
        <LayoutEditor
          eyebrow={t("Activity", "Attività")}
          kind={kind}
          layout={layout}
          onDone={() => setEditing(false)}
        />
      ) : (
        <>
          <div className="flex justify-end">
            <TuneButton onClick={() => setEditing(true)} />
          </div>
          <Sections
            layout={layout}
            isOpen={(id) =>
              (id === "charts" && chartsNow) || (id === "zones" && asked.focus === "distribution")
            }
            onToggle={(id) => id === "charts" && setChartsNow(false)}
            hints={{
              intervals: intervals.length ? String(intervals.length) : undefined,
              brioche: a.brioches ? String(a.brioches) : undefined,
            }}
            render={(sec) => {
              switch (sec.id) {
                case "feel":
                  return (
                    <div className="space-y-3">
                      <FeelPanel a={a} />
                      <PlanCompare a={a} watts={streams?.watts} ftp={a.icu_ftp} />
                    </div>
                  );
                case "numbers": {
                  const cards = sec.numbers.filter((n) => !n.hidden);
                  return cards.length ? (
                    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                      {cards.map((n) => (
                        <Fragment key={n.id}>{statCards[n.id]}</Fragment>
                      ))}
                    </div>
                  ) : null;
                }
                case "zones":
                  return (
                    <div className="space-y-4">
                      {isRun && runZones?.some((v) => v > 0) && (
                        <Panel
                          title={t("Time in pace zones (GAP)", "Tempo nelle zone di passo (GAP)")}
                        >
                          <ZoneBar secs={runZones} names={RUN_ZONE_NAMES} />
                        </Panel>
                      )}
                      <RideDistribution
                        a={a}
                        streams={streams}
                        sport={isRun ? "run" : "ride"}
                        {...(asked.metric ? { initial: asked.metric } : {})}
                        focused={asked.focus === "distribution"}
                      />
                    </div>
                  );
                case "splits":
                  return streams ? (
                    <RunSplits streams={streams} threshold={runThreshold} tops={zoneTops().pace} />
                  ) : null;
                case "blocks":
                  return !isRun && a.icu_ftp && (a.icu_intervals?.length ?? 0) > 0 ? (
                    <Panel title={t("Workout blocks", "Blocchi di allenamento")}>
                      <WorkoutBlocks
                        intervals={a.icu_intervals ?? []}
                        ftp={a.icu_ftp}
                        selected={workId}
                        onSelect={(id) => select(id, "blocks")}
                      />
                      <p className="mt-2 text-xs text-muted-foreground">
                        {t(
                          "Tap a block to see just that work on the map and charts.",
                          "Tocca un blocco per vedere solo quel lavoro su mappa e grafici.",
                        )}
                      </p>
                    </Panel>
                  ) : null;
                case "climbs":
                  return streams ? (
                    <div id="ride-map" className="scroll-mt-16">
                      <Climbs
                        a={a}
                        streams={streams}
                        weight={weight}
                        segments={segments}
                        segHover={segHover}
                        work={work}
                        onClear={() => setWorkId(null)}
                      />
                    </div>
                  ) : (
                    <Panel title={t("Elevation & climbs", "Altimetria e salite")}>
                      <p className="py-6 text-center text-sm text-muted-foreground">
                        {t("Loading activity data…", "Caricamento dati attività…")}
                      </p>
                    </Panel>
                  );
                case "segments":
                  return streams ? (
                    <RideSegments
                      segments={segments}
                      weight={weight}
                      segHover={segHover}
                      onHover={setSegHover}
                    />
                  ) : null;
                case "charts":
                  return (
                    <Panel title={t("Charts", "Grafici")}>
                      {work && <WorkBar work={work} onClear={() => setWorkId(null)} />}
                      {streams ? (
                        <RideCharts
                          a={a}
                          streams={streams}
                          work={work}
                          cp={isRun ? null : cp}
                          chosen={sec.numbers}
                          onChoose={(chart, hidden) =>
                            layout.change(setNumberHidden(layout.layout, "charts", chart, hidden))
                          }
                        />
                      ) : (
                        <p className="py-6 text-center text-sm text-muted-foreground">
                          {t("Loading activity data…", "Caricamento dati attività…")}
                        </p>
                      )}
                    </Panel>
                  );
                case "intervals":
                  return intervals.length > 0 ? (
                    <Panel title={`${t("Intervals", "Intervalli")} · ${intervals.length}`}>
                      <div className="-mx-2 divide-y divide-border text-sm">
                        {intervals.map((i) => (
                          <button
                            key={i.id}
                            type="button"
                            aria-pressed={workId === i.id}
                            onClick={() => select(workId === i.id ? null : i.id, "list")}
                            className={cn(
                              "stat-num flex w-full justify-between rounded-md px-2 py-2.5 text-left transition-colors hover:bg-secondary",
                              workId === i.id && "bg-secondary/60",
                            )}
                          >
                            <span className="font-sans">{i.label ?? i.type}</span>
                            <span className="flex gap-4">
                              <span>{formatDuration(i.moving_time)}</span>
                              {!isRun && (
                                <span className="w-14 text-right">{r(i.average_watts, "W")}</span>
                              )}
                              <span className="w-16 text-right text-fatigue">
                                {r(i.average_heartrate, " bpm")}
                              </span>
                            </span>
                          </button>
                        ))}
                      </div>
                    </Panel>
                  ) : null;
                case "brioche":
                  return <Brioches a={a} />;
                case "monkey":
                  return <Monkey a={a} />;
                case "visibility":
                  return (
                    <RideVisibility
                      rideId={a.id}
                      day={a.start_date_local.slice(0, 10)}
                      sport={sportOfActivity(a)}
                    />
                  );
                default:
                  return null;
              }
            }}
          />
        </>
      )}
      <DeleteRide id={a.id} armed={!!asked.delete} />
    </div>
  );
}

/** Removed for good, in two steps: a recorded activity doesn't come back. Arrives ready to confirm when typed. */
function DeleteRide({ id, armed }: { id: string; armed: boolean }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(armed);
  const [busy, setBusy] = useState(false);
  const here = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (armed) here.current?.scrollIntoView({ block: "center" });
  }, [armed]);
  return (
    <div ref={here} className="flex flex-wrap justify-end gap-2">
      {confirm && (
        <Button variant="ghost" onClick={() => setConfirm(false)}>
          {t("Cancel", "Annulla")}
        </Button>
      )}
      <Button
        variant={confirm ? "destructive" : "ghost"}
        disabled={busy}
        onClick={async () => {
          if (!confirm) return setConfirm(true);
          setBusy(true);
          try {
            await deleteActivity(id);
            await qc.invalidateQueries();
            toast.success(t("Activity deleted", "Attività eliminata"));
            void navigate({ to: "/rides" });
          } catch {
            toast.error(t("Couldn't delete the activity", "Impossibile eliminare l'attività"));
            setBusy(false);
          }
        }}
      >
        {confirm
          ? sourceKind() === "native"
            ? t("Delete for good", "Elimina definitivamente")
            : t(
                "Delete for good, on intervals.icu too",
                "Elimina definitivamente, anche su intervals.icu",
              )
          : t("Delete activity", "Elimina attività")}
      </Button>
    </div>
  );
}

const FEEL_TONE = [
  "var(--pine)",
  "var(--fitness)",
  "var(--birch)",
  "var(--autumn)",
  "var(--lingon)",
];

/** How it went: the numbers come after. It counts toward the next days' crown and sky. */
function FeelPanel({ a }: { a: ActivityDetail }) {
  const { id, feel } = a;
  const qc = useQueryClient();
  const saved = feel != null && feel >= 1 ? feel : null;
  const [value, setValue] = useState(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => setValue(saved), [saved]);

  async function pick(n: number) {
    const next = value === n ? null : n;
    const prev = value;
    setValue(next);
    setBusy(true);
    try {
      await setActivityFeel(id, next);
      await qc.invalidateQueries({ queryKey: ["activity", id] });
      await qc.invalidateQueries({ queryKey: ["activities"] });
    } catch {
      setValue(prev);
      toast.error(t("Couldn't save", "Impossibile salvare"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t("How did it feel?", "Com'è andata?")}>
      <div className="grid grid-cols-5 gap-1.5" role="group">
        {FEEL_LABEL.map((label, i) => {
          const on = value === i + 1;
          return (
            <button
              key={label}
              type="button"
              disabled={busy}
              aria-pressed={on}
              onClick={() => void pick(i + 1)}
              className={cn(
                "flex min-h-11 flex-col items-center justify-center gap-1 rounded-md border px-0.5 py-1.5 text-[11px] sm:text-xs",
                on
                  ? "border-transparent bg-secondary text-foreground"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
              style={on ? { boxShadow: `inset 0 0 0 1.5px ${FEEL_TONE[i]}` } : undefined}
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: FEEL_TONE[i] }}
              />
              {label}
            </button>
          );
        })}
      </div>
      <PlanRating a={a} />
    </Panel>
  );
}

/**
 * Brioches eaten on the ride, saved as a "Brioches: n" line in its intervals.icu description. Each one perches as a
 * bird on the ride's branch in the tree.
 */
function Brioches({ a }: { a: ActivityDetail }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const saved = briochesIn(a.description);
  const [count, setCount] = useState(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => setCount(saved), [saved]);

  async function set(n: number) {
    const prev = count;
    setCount(n);
    setBusy(true);
    try {
      await setActivityDescription(a.id, withBrioches(a.description, n));
      await qc.invalidateQueries({ queryKey: ["activity", a.id] });
      await qc.invalidateQueries({ queryKey: ["activities"] });
    } catch {
      setCount(prev);
      toast.error(t("Couldn't save", "Impossibile salvare"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel
      title={`${t("Brioches", "Brioche")}${saved ? ` · ${saved}` : ""}`}
      action={<ShowHide open={open} onToggle={() => setOpen((v) => !v)} />}
    >
      <FuelLine a={a} brioches={count} />
      {open && (
        <div className="mt-3 space-y-3">
          <div className="flex items-center justify-center gap-6">
            <Button
              variant="outline"
              size="icon"
              className="size-11"
              aria-label={t("One less", "Una in meno")}
              disabled={busy || count === 0}
              onClick={() => set(count - 1)}
            >
              <Minus />
            </Button>
            <span className="stat-num w-12 text-center text-4xl font-semibold" aria-live="polite">
              {count}
            </span>
            <Button
              variant="outline"
              size="icon"
              className="size-11"
              aria-label={t("One more", "Una in più")}
              disabled={busy || count >= 99}
              onClick={() => set(count + 1)}
            >
              <Plus />
            </Button>
          </div>
          <p className="text-center text-sm text-muted-foreground">
            {t(
              "Each brioche perches as a bird on this activity's branch.",
              "Ogni brioche si posa come un uccellino sul ramo di questa attività.",
            )}
          </p>
        </div>
      )}
    </Panel>
  );
}

/**
 * A monkey on your back on this ride, saved as a "Monkey: yes" line in its intervals.icu description. It hangs from
 * the tip of the ride's branch in the tree and bends it.
 */
function Monkey({ a }: { a: ActivityDetail }) {
  const qc = useQueryClient();
  const saved = monkeyIn(a.description);
  const [on, setOn] = useState(saved);
  const [busy, setBusy] = useState(false);
  useEffect(() => setOn(saved), [saved]);

  async function set(next: boolean) {
    setOn(next);
    setBusy(true);
    try {
      await setActivityDescription(a.id, withMonkey(a.description, next));
      await qc.invalidateQueries({ queryKey: ["activity", a.id] });
      await qc.invalidateQueries({ queryKey: ["activities"] });
    } catch {
      setOn(!next);
      toast.error(t("Couldn't save", "Impossibile salvare"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel title={t("Monkey", "Scimmia")}>
      <label className="flex min-h-11 items-center justify-between gap-3">
        <span className="text-sm">
          {t("I had a monkey on my back", "Avevo la scimmia sulla schiena")}
        </span>
        <Switch checked={on} disabled={busy} onCheckedChange={(v) => void set(v)} />
      </label>
      <p className="mt-2 text-sm text-muted-foreground">
        {t(
          "A monkey hangs from this activity's branch, and the branch bends.",
          "Una scimmia si appende al ramo di questa attività, e il ramo si piega.",
        )}
      </p>
    </Panel>
  );
}

/** Carbs burned, eaten and suggested for this ride, with how many brioches to change next time. */
function FuelLine({ a, brioches }: { a: ActivityDetail; brioches: number }) {
  const isRun = isSport(a, "run");
  const { data: athlete } = useQuery(athleteQuery());
  const { data: summary } = useQuery({
    queryKey: ["run-summary", a.id],
    queryFn: () => getRunSummary(a.id),
    enabled: isRun,
    staleTime: Infinity,
  });
  const f = rideFuel(
    a,
    brioches,
    isRun
      ? { kcal: summary && athlete?.weight ? runKcal(summary.gapDistance, athlete.weight) : null }
      : undefined,
  );
  if (f.burned == null && !f.target.high) return null;
  const tone =
    f.verdict === "under" ? "text-birch" : f.verdict === "over" ? "text-fitness" : "text-pine";
  const next =
    f.verdict === "ok" || f.advice === 0
      ? t("Fuelling on target.", "Hai mangiato il giusto.")
      : f.advice > 0
        ? t(
            `${f.advice} more brioche${f.advice > 1 ? "s" : ""} next time.`,
            `${f.advice} brioche in più la prossima volta.`,
          )
        : t(
            `${-f.advice} fewer brioche${f.advice < -1 ? "s" : ""} would do.`,
            `${-f.advice} brioche in meno basterebbero.`,
          );
  return (
    <div className="space-y-1 text-sm">
      <p className="stat-num">
        {f.burned != null && (
          <>
            {t(
              `Burned ~${Math.round(f.burned)} g carbs`,
              `Bruciati ~${Math.round(f.burned)} g di carboidrati`,
            )}{" "}
            ·{" "}
          </>
        )}
        {t(`ate ${f.eaten} g`, `mangiati ${f.eaten} g`)}
        {f.target.high > 0 &&
          ` · ${t("target", "obiettivo")} ${Math.round(f.target.low)}–${Math.round(f.target.high)} g`}
      </p>
      {f.target.high > 0 ? (
        <p className={cn("font-medium", tone)}>{next}</p>
      ) : (
        <p className="text-muted-foreground">
          {t(
            isRun
              ? "Under 75 minutes: breakfast is enough, nothing needed on the run."
              : "Under 75 minutes: breakfast is enough, nothing needed on the bike.",
            isRun
              ? "Sotto i 75 minuti: basta la colazione, niente da mangiare in corsa."
              : "Sotto i 75 minuti: basta la colazione, niente da mangiare in bici.",
          )}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {isRun
          ? t(
              `Estimate: distance, climbing and weight give the carbs burned; targets are the ACSM guidelines, lowered for running (30–50 g/h up to 2.5 h, 45–75 g/h beyond). 1 brioche ≈ ${BRIOCHE_G} g.`,
              `Stima: distanza, dislivello e peso danno i carboidrati bruciati; gli obiettivi sono le linee guida ACSM, ridotte per la corsa (30–50 g/h fino a 2,5 h, 45–75 g/h oltre). 1 brioche ≈ ${BRIOCHE_G} g.`,
            )
          : t(
              `Estimate: work and intensity give the carbs burned; targets follow the ACSM guidelines (30–60 g/h up to 2.5 h, 60–90 g/h beyond). 1 brioche ≈ ${BRIOCHE_G} g.`,
              `Stima: lavoro e intensità danno i carboidrati bruciati; gli obiettivi seguono le linee guida ACSM (30–60 g/h fino a 2,5 h, 60–90 g/h oltre). 1 brioche ≈ ${BRIOCHE_G} g.`,
            )}
      </p>
    </div>
  );
}

type Work = {
  id: number;
  label: string;
  startKm: number;
  endKm: number;
  secs: number;
  watts: number | null;
  hr: number | null;
};

/** Where an interval lies along the ride: its times matched to the streams' distance. */
function workOf(
  a: ActivityDetail,
  streams: RideStreams | undefined,
  id: number | null,
): Work | null {
  const iv = id != null ? a.icu_intervals?.find((i) => i.id === id) : undefined;
  if (!iv || !streams || iv.start_time == null || iv.end_time == null) return null;
  const at = (t: number) => {
    const i = streams.time.findIndex((x) => x >= t);
    return i < 0 ? streams.time.length - 1 : i;
  };
  const km = (i: number) => (streams.distance[i] ?? 0) / 1000;
  return {
    id: iv.id,
    label: iv.label ?? iv.type ?? t("Interval", "Intervallo"),
    startKm: km(at(iv.start_time)),
    endKm: km(at(iv.end_time)),
    secs: iv.end_time - iv.start_time,
    watts: iv.average_watts,
    hr: iv.average_heartrate,
  };
}

/** What's selected, and the way back to the whole ride. */
function WorkBar({ work, onClear }: { work: Work; onClear: () => void }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-secondary/60 px-3 py-2 text-sm">
      <span className="stat-num min-w-0">
        <span className="font-sans font-medium">{work.label}</span> · {formatDuration(work.secs)}
        {work.watts != null && ` · ${Math.round(work.watts)} W`}
        {work.hr != null && ` · ${Math.round(work.hr)} bpm`}
      </span>
      <Button size="sm" variant="ghost" onClick={onClear} className="shrink-0">
        {t("Whole activity", "Attività intera")}
      </Button>
    </div>
  );
}

function ShowHide({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <Button size="sm" variant="ghost" onClick={onToggle} aria-expanded={open}>
      {open ? t("Hide", "Nascondi") : t("Show", "Mostra")}
      <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
    </Button>
  );
}

/** The segments an activity passes, read once for the map and for their own section. */
function useRideSegments(a: ActivityDetail, streams: RideStreams | undefined) {
  // Saved segments as the library sees them (old stars follow their climb's shared stretch); no history sync here.
  // Rank this activity only among its own sport's efforts.
  const sport = sportOfActivity(a) ?? "ride";
  const isRun = sport === "run";
  const store = useSegmentLibrary({ sync: false, sport });
  const nameOf = useSegmentNames(store.list);
  const track = useMemo(
    () =>
      streams?.lat.length
        ? trackFromStreams({ id: a.id, name: a.name, date: a.start_date_local }, streams)
        : null,
    [a, streams],
  );
  // Every segment (saved + recurring auto) this ride went through, in riding order, ranked against all efforts.
  const onRide = useMemo(() => {
    if (!track) return [];
    const cells = new Set(track.lat.map((la, i) => cellOf(la, track.lng[i]!)));
    return store.list
      .filter((s) => mayPass(cells, s))
      .flatMap((seg) =>
        findAttempts(track, seg).map((at) => {
          const others = attemptsIn(store.efforts[seg.effortsKey], sport).filter(
            (o) => o.trackId !== track.id,
          );
          return {
            seg,
            at,
            rank: 1 + others.filter((o) => o.duration < at.duration).length,
            of: others.length + 1,
          };
        }),
      )
      .sort((x, y) => x.at.i0 - y.at.i0);
  }, [track, store.list, store.efforts, sport]);
  // An outdoor ride missing from the segment index (e.g. uploaded late) is analysed now, so its efforts also
  // count in each segment's standings and the rank shown here is against every effort.
  const outdoor = !!track && isOutdoorActivity(a);
  useEffect(() => {
    if (outdoor)
      void segmentEngine
        .ensureRide({
          id: a.id,
          name: a.name,
          date: a.start_date_local,
          ...(isRun ? { sport } : {}),
        })
        .catch((e) => console.warn("Couldn't add the ride to the segment index", e));
  }, [outdoor, a.id, a.name, a.start_date_local, isRun, sport]);
  return { sport, isRun, store, nameOf, track, onRide };
}

function Climbs({
  a,
  streams,
  weight,
  segments,
  segHover,
  work,
  onClear,
}: {
  a: ActivityDetail;
  streams: RideStreams;
  weight: number | null;
  segments: ReturnType<typeof useRideSegments>;
  segHover: number | null;
  work: Work | null;
  onClear: () => void;
}) {
  const { store, track, onRide, sport, isRun } = segments;
  const [hover, setHover] = useState<number | null>(null);
  const [hoverKm, setHoverKm] = useState<number | null>(null);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [name, setName] = useState("");
  const savedList = useMemo(() => store.list.filter((s) => s.saved), [store.list]);
  const nameOf = segments.nameOf;
  const climbs = useMemo(
    () =>
      detectClimbs({
        distance: streams.distance,
        altitude: streams.altitude,
        time: streams.time,
        watts: streams.watts,
        heartrate: streams.heartrate,
      }),
    [streams],
  );
  const totalKm = (streams.distance.at(-1) ?? 0) / 1000;

  // Map: the ride, its climbs by category, and the segment being marked with the slider.
  const at = (km: number) => {
    const i = track ? track.dist.findIndex((d) => d >= km * 1000) : -1;
    return i < 0 ? (track?.dist.length ?? 1) - 1 : i;
  };
  const cut = (a: number, b: number) => ({
    lat: track!.lat.slice(at(a), at(b) + 1),
    lng: track!.lng.slice(at(a), at(b) + 1),
  });
  const mapLines = useMemo<MapLine[]>(() => {
    if (!track) return [];
    const ls: MapLine[] = [
      { lat: track.lat, lng: track.lng, color: "var(--foreground)", weight: 3, opacity: 0.55 },
    ];
    climbs.forEach((c, i) =>
      ls.push({
        ...cut(c.startKm, c.endKm),
        color: CAT_COLOR[c.category],
        weight: hover === i ? 9 : 6,
        tooltip: `${t("Climb", "Salita")} ${i + 1} · ${(c.length / 1000).toFixed(1)} km @ ${c.avgGrade.toFixed(1)}%`,
      }),
    );
    if (range) ls.push({ ...cut(range[0], range[1]), color: "#ffffff", weight: 7 });
    if (work && !range) ls.push({ ...cut(work.startKm, work.endKm), color: "#ffffff", weight: 8 });
    const sh = segHover != null ? onRide[segHover] : undefined;
    if (sh)
      ls.push({
        lat: track.lat.slice(sh.at.i0, sh.at.i1 + 1),
        lng: track.lng.slice(sh.at.i0, sh.at.i1 + 1),
        color: "#ffffff",
        weight: 8,
      });
    return ls;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track, climbs, hover, range, segHover, onRide, work]);
  const mapPins = useMemo<MapPin[]>(() => {
    if (!track) return [];
    const p = (km: number) => ({ lat: track.lat[at(km)]!, lng: track.lng[at(km)]! });
    if (range)
      return [
        { ...p(range[0]), color: "var(--pine)", label: t("Segment start", "Inizio segmento") },
        { ...p(range[1]), color: "var(--lingon)", label: t("Segment finish", "Fine segmento") },
      ];
    return [
      {
        lat: track.lat[0]!,
        lng: track.lng[0]!,
        color: "var(--pine)",
        label: t("Start", "Partenza"),
      },
      {
        lat: track.lat.at(-1)!,
        lng: track.lng.at(-1)!,
        color: "var(--lingon)",
        label: t("Finish", "Arrivo"),
      },
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track, range]);
  const cursor =
    track && hoverKm != null
      ? { lat: track.lat[at(hoverKm)]!, lng: track.lng[at(hoverKm)]! }
      : null;
  const savedFor = (startKm: number, endKm: number) =>
    track ? (savedList.find((s) => isClimbOnTrack(track, s, startKm, endKm)) ?? null) : null;

  function saveRange() {
    if (!track || !range) return;
    const seg = segmentFromRange(track, range[0], range[1], "custom", name.trim() || undefined);
    store.save(seg, !!name.trim());
    toast.success(
      name.trim()
        ? t(`Saved “${seg.name}”`, `Salvato “${seg.name}”`)
        : t(
            "Segment saved; it gets its name from the map",
            "Segmento salvato; prenderà il nome dalla mappa",
          ),
    );
    setRange(null);
    setName("");
  }

  return (
    <Panel
      title={`${track ? t("Map, elevation & climbs", "Mappa, altimetria e salite") : t("Elevation & climbs", "Altimetria e salite")}${climbs.length ? ` · ${climbs.length}` : ""}`}
      action={
        track && !range ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              setRange([Math.min(1, totalKm / 3), Math.min(totalKm, Math.max(2, totalKm / 2))])
            }
          >
            <Plus /> {t("Segment", "Segmento")}
          </Button>
        ) : undefined
      }
    >
      {work && <WorkBar work={work} onClear={onClear} />}
      {track && (
        <RouteMap
          fitKey={a.id}
          lines={mapLines}
          pins={mapPins}
          cursor={cursor}
          focus={work ? { key: `work-${work.id}`, ...cut(work.startKm, work.endKm) } : null}
          className="mb-4"
        />
      )}
      <ElevationProfile
        distance={streams.distance}
        time={streams.time}
        altitude={streams.altitude}
        climbs={climbs}
        highlight={hover}
        selection={range ?? (work ? [work.startKm, work.endKm] : null)}
        onHoverKm={setHoverKm}
      />

      {range && (
        <div className="mt-4 space-y-3 rounded-lg bg-background/50 p-3">
          <div className="stat-num flex justify-between text-xs text-muted-foreground">
            <span>
              {t("Start", "Inizio")} {range[0].toFixed(2)} km
            </span>
            <span>{((range[1] - range[0]) * 1000).toFixed(0)} m</span>
            <span>
              {t("Finish", "Fine")} {range[1].toFixed(2)} km
            </span>
          </div>
          <Slider
            min={0}
            max={totalKm}
            step={0.01}
            minStepsBetweenThumbs={20}
            value={range}
            onValueChange={(v) => setRange([v[0]!, v[1]!])}
          />
          <div className="flex gap-2">
            <Input
              placeholder={t("Segment name (optional)", "Nome segmento (facoltativo)")}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <Button onClick={saveRange}>{t("Save", "Salva")}</Button>
            <Button variant="ghost" onClick={() => setRange(null)}>
              {t("Cancel", "Annulla")}
            </Button>
          </div>
        </div>
      )}

      {climbs.length > 0 && (
        <>
          {/* Phone: one compact row per climb instead of a table wider than the screen. */}
          <div className="-mx-4 mt-4 divide-y divide-border md:hidden">
            {climbs.map((c, i) => {
              const saved = savedFor(c.startKm, c.endKm);
              // Two short lines that fit a phone: shape (length, grades), then effort (VAM, power).
              const effort = [
                c.vam != null && `VAM ${Math.round(c.vam)}`,
                isRun && c.duration > 0 && paceLabel(c.length / c.duration),
                !isRun && c.avgWatts != null && `${Math.round(c.avgWatts)} W`,
                !isRun && c.avgWatts && weight && `${(c.avgWatts / weight).toFixed(2)} W/kg`,
              ].filter(Boolean);
              return (
                <div
                  key={i}
                  className={cn(
                    "flex items-center gap-1 pr-2 transition-colors",
                    hover === i && "bg-secondary/60",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setHover(hover === i ? null : i)}
                    className="flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left active:bg-secondary/40"
                  >
                    <span className="stat-num w-5 shrink-0 text-sm text-muted-foreground">
                      {i + 1}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="stat-num flex items-center gap-2 text-sm">
                        <span
                          className="rounded px-1.5 py-0.5 text-xs font-semibold text-background"
                          style={{ background: CAT_COLOR[c.category] }}
                        >
                          {isRun
                            ? `${Math.round(c.gain)} m`
                            : c.category === "Uncat"
                              ? "–"
                              : c.category === "HC"
                                ? "HC"
                                : `Cat ${c.category}`}
                        </span>
                        {(c.length / 1000).toFixed(1)} km · {c.avgGrade.toFixed(1)}%
                      </span>
                      <span className="stat-num block text-xs text-muted-foreground">
                        Max {c.maxGrade.toFixed(1)}%
                        {effort.length > 0 && ` · ${effort.join(" · ")}`}
                      </span>
                    </span>
                    <span className="stat-num shrink-0 text-right text-base font-semibold">
                      {formatClock(c.duration)}
                    </span>
                  </button>
                  {track ? (
                    <button
                      aria-label={
                        saved?.starred
                          ? t("Unstar climb", "Togli dai preferiti")
                          : t("Star climb", "Aggiungi ai preferiti")
                      }
                      onClick={() =>
                        store.toggleStar(
                          saved ?? segmentFromRange(track, c.startKm, c.endKm, "auto"),
                        )
                      }
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg active:bg-secondary/60"
                    >
                      <Star
                        className={cn(
                          "h-5 w-5",
                          saved?.starred ? "fill-birch text-birch" : "text-muted-foreground",
                        )}
                      />
                    </button>
                  ) : (
                    <span className="w-11 shrink-0" />
                  )}
                </div>
              );
            })}
          </div>
          <div className="-mx-4 mt-4 hidden overflow-x-auto px-4 md:block">
            <table className="stat-num w-full min-w-[560px] text-sm">
              <thead>
                <tr className="eyebrow text-left">
                  <th className="py-2 font-normal">#</th>
                  <th className="font-normal">{isRun ? t("Up", "D+") : "Cat"}</th>
                  <th className="text-right font-normal">Km</th>
                  <th className="text-right font-normal">{t("Avg", "Media")}</th>
                  <th className="text-right font-normal">Max</th>
                  <th className="text-right font-normal">{t("Time", "Tempo")}</th>
                  <th className="text-right font-normal">VAM</th>
                  <th className="text-right font-normal">
                    {isRun ? t("Pace", "Passo") : t("Power", "Potenza")}
                  </th>
                  {!isRun && <th className="text-right font-normal">W/kg</th>}
                  {track && <th />}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {climbs.map((c, i) => {
                  const saved = savedFor(c.startKm, c.endKm);
                  return (
                    <tr
                      key={i}
                      onMouseEnter={() => setHover(i)}
                      onMouseLeave={() => setHover(null)}
                      onClick={() => setHover(hover === i ? null : i)}
                      className={cn("transition-colors", hover === i && "bg-secondary/60")}
                    >
                      <td className="py-2 text-muted-foreground">{i + 1}</td>
                      <td>
                        <span
                          className="rounded px-1.5 py-0.5 text-xs font-semibold text-background"
                          style={{ background: CAT_COLOR[c.category] }}
                        >
                          {isRun
                            ? `${Math.round(c.gain)} m`
                            : c.category === "Uncat"
                              ? "–"
                              : c.category === "HC"
                                ? "HC"
                                : `Cat ${c.category}`}
                        </span>
                      </td>
                      <td className="text-right">{(c.length / 1000).toFixed(1)}</td>
                      <td className="text-right">{c.avgGrade.toFixed(1)}%</td>
                      <td className="text-right">{c.maxGrade.toFixed(1)}%</td>
                      <td className="text-right">{formatClock(c.duration)}</td>
                      <td className="text-right">{r(c.vam)}</td>
                      <td className="text-right">
                        {isRun
                          ? c.duration > 0
                            ? formatPace(c.length / c.duration)
                            : "–"
                          : r(c.avgWatts, "W")}
                      </td>
                      {!isRun && (
                        <td className="text-right">
                          {c.avgWatts && weight ? (c.avgWatts / weight).toFixed(2) : "–"}
                        </td>
                      )}
                      {track && (
                        <td className="text-right">
                          <button
                            aria-label={
                              saved?.starred
                                ? t("Unstar climb", "Togli dai preferiti")
                                : t("Star climb", "Aggiungi ai preferiti")
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              store.toggleStar(
                                saved ?? segmentFromRange(track, c.startKm, c.endKm, "auto"),
                              );
                            }}
                            className="p-1"
                          >
                            <Star
                              className={cn(
                                "h-4 w-4",
                                saved?.starred ? "fill-birch text-birch" : "text-muted-foreground",
                              )}
                            />
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}

function RideSegments({
  segments,
  weight,
  segHover,
  onHover,
}: {
  segments: ReturnType<typeof useRideSegments>;
  weight: number | null;
  segHover: number | null;
  onHover: (i: number | null) => void;
}) {
  const { store, track, onRide, nameOf, sport, isRun } = segments;
  return (
    <Panel
      title={`${t("Segments on this activity", "Segmenti in questa attività")}${onRide.length ? ` · ${onRide.length}` : ""}`}
    >
      {onRide.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          {track
            ? store.ridesAnalysed
              ? t(
                  "This activity doesn't pass any of your segments.",
                  "Questa attività non passa da nessuno dei tuoi segmenti.",
                )
              : t(
                  "Open Segments once to analyse your activities; recurring climbs will then show up here.",
                  "Apri Segmenti una volta per analizzare le attività; le salite ricorrenti appariranno qui.",
                )
            : t("No GPS on this activity.", "Nessun GPS in questa attività.")}
        </p>
      ) : (
        <>
          {/* Phone: one compact row per segment instead of a table wider than the screen. */}
          <div className="-mx-4 divide-y divide-border md:hidden">
            {onRide.map(({ seg, at, rank, of }) => {
              const effort = [
                isRun && paceLabel(at.speed / 3.6),
                !isRun && at.avgWatts != null && `${Math.round(at.avgWatts)} W`,
                !isRun && at.avgWatts && weight && `${(at.avgWatts / weight).toFixed(2)} W/kg`,
                at.vam != null && `VAM ${Math.round(at.vam)}`,
                at.avgHr != null && `${Math.round(at.avgHr)} bpm`,
              ].filter(Boolean);
              return (
                <Link
                  key={`${seg.id}-${at.i0}`}
                  to="/segments/$id"
                  params={{ id: seg.id }}
                  search={{ sport }}
                  className="flex items-center gap-3 px-4 py-3 active:bg-secondary/40"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">
                      {seg.starred && (
                        <Star className="mr-1 inline h-3.5 w-3.5 fill-birch text-birch" />
                      )}
                      {nameOf(seg)}
                    </span>
                    <span className="stat-num block truncate text-xs text-muted-foreground">
                      {segmentSummary(seg, sport)}
                    </span>
                    {effort.length > 0 && (
                      <span className="stat-num block truncate text-xs text-muted-foreground">
                        {effort.join(" · ")}
                      </span>
                    )}
                  </span>
                  <span className="stat-num shrink-0 text-right">
                    <span className="block text-base font-semibold">
                      {formatClock(at.duration)}
                    </span>
                    {rank === 1 && of > 1 ? (
                      <span className="inline-flex items-center gap-1 rounded bg-birch px-1.5 py-0.5 text-[10px] font-semibold text-background">
                        <Trophy className="h-3 w-3" /> {t("PR", "Record")}
                      </span>
                    ) : (
                      <span className="block text-xs text-muted-foreground">
                        {rank}/{of}
                      </span>
                    )}
                  </span>
                </Link>
              );
            })}
          </div>
          <div className="-mx-4 hidden overflow-x-auto px-4 md:block">
            <table className="stat-num w-full min-w-[600px] text-sm">
              <thead>
                <tr className="eyebrow text-left">
                  <th className="py-2 font-normal">{t("Segment", "Segmento")}</th>
                  <th className="text-right font-normal">{t("Time", "Tempo")}</th>
                  <th className="text-right font-normal">{t("Rank", "Pos.")}</th>
                  <th className="text-right font-normal">
                    {isRun ? t("Pace", "Passo") : t("Power", "Potenza")}
                  </th>
                  {!isRun && <th className="text-right font-normal">W/kg</th>}
                  <th className="text-right font-normal">VAM</th>
                  <th className="text-right font-normal">{t("HR", "FC")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {onRide.map(({ seg, at, rank, of }, i) => (
                  <tr
                    key={`${seg.id}-${at.i0}`}
                    onMouseEnter={() => onHover(i)}
                    onMouseLeave={() => onHover(null)}
                    className={cn("transition-colors", segHover === i && "bg-secondary/60")}
                  >
                    <td className="max-w-0 py-2 pr-3 font-sans">
                      <Link
                        to="/segments/$id"
                        params={{ id: seg.id }}
                        search={{ sport }}
                        className="block truncate font-medium hover:text-primary"
                      >
                        {seg.starred && (
                          <Star className="mr-1 inline h-3.5 w-3.5 fill-birch text-birch" />
                        )}
                        {nameOf(seg)}
                      </Link>
                      <div className="stat-num truncate text-xs text-muted-foreground">
                        {segmentSummary(seg, sport)}
                      </div>
                    </td>
                    <td className="text-right">{formatClock(at.duration)}</td>
                    <td className="text-right">
                      {rank === 1 && of > 1 ? (
                        <span className="inline-flex items-center gap-1 rounded bg-birch px-1.5 py-0.5 text-[10px] font-semibold text-background">
                          <Trophy className="h-3 w-3" /> {t("PR", "Record")}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">
                          {rank}
                          <span className="text-[10px]">/{of}</span>
                        </span>
                      )}
                    </td>
                    <td className="text-right">
                      {isRun ? formatPace(at.speed / 3.6) : r(at.avgWatts, "W")}
                    </td>
                    {!isRun && (
                      <td className="text-right">
                        {at.avgWatts && weight ? (at.avgWatts / weight).toFixed(2) : "–"}
                      </td>
                    )}
                    <td className="text-right">{r(at.vam)}</td>
                    <td className="text-right text-fatigue">{r(at.avgHr)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}

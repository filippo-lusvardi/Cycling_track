import { useMemo } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ChartXSwitch } from "@/components/ChartXSwitch";
import { useChartX } from "@/hooks/use-chart-x";
import { secAtKm, timeTick, timeTicks } from "@/lib/chart-x";
import type { Climb, ClimbCategory } from "@/lib/climbs";
import { t } from "@/lib/i18n";
import { formatClock } from "@/lib/training";

export const CAT_COLOR: Record<ClimbCategory, string> = {
  HC: "var(--z6)",
  "1": "var(--z5)",
  "2": "var(--z4)",
  "3": "var(--z3)",
  "4": "var(--z2)",
  Uncat: "var(--z1)",
};

/**
 * Altitude along the distance, or along elapsed time (the switch shared with the other activity charts), with detected
 * climbs shaded by category, plus an optional selected range. Climbs and ranges are given in km either way.
 */
export function ElevationProfile({
  distance,
  time,
  altitude,
  climbs,
  highlight,
  selection,
  onHoverKm,
}: {
  distance: number[];
  /** Seconds since the start per sample; without it the profile stays on distance. */
  time?: number[];
  altitude: number[];
  climbs: Climb[];
  highlight?: number | null;
  selection?: [number, number] | null;
  /** Distance under the pointer, for a map marker to follow. */
  onHoverKm?: (km: number | null) => void;
}) {
  const [chosenX, setX] = useChartX();
  const timed = !!time && time.length >= Math.min(distance.length, altitude.length);
  const x = timed ? chosenX : "km";
  const data = useMemo(() => {
    const n = Math.min(distance.length, altitude.length);
    const step = Math.max(1, Math.ceil(n / 800));
    const out: { km: number; sec: number; alt: number }[] = [];
    const t0 = time?.[0] ?? 0;
    for (let i = 0; i < n; i += step) {
      const alt = altitude[i];
      if (alt != null && Number.isFinite(alt))
        out.push({ km: distance[i]! / 1000, sec: (time?.[i] ?? t0) - t0, alt });
    }
    return out;
  }, [distance, time, altitude]);
  // Climbs and ranges come in km: on a time axis they sit where the activity passed those km.
  const at = (km: number) => (x === "km" ? km : secAtKm(data, km));
  if (data.length < 2)
    return (
      <p className="text-sm text-muted-foreground">
        {t("No altitude data for this activity.", "Nessun dato altimetrico per questa attività.")}
      </p>
    );

  const end = data.at(-1)![x];
  return (
    <>
      {timed && (
        <div className="mb-2 flex justify-end">
          <ChartXSwitch value={x} onChange={setX} />
        </div>
      )}
      <div className="h-48 sm:h-56">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={data}
            margin={{ left: -16, right: 4, top: 8 }}
            onMouseMove={(st) => {
              const i = st?.activeTooltipIndex;
              onHoverKm?.(i != null && data[i] ? data[i].km : null);
            }}
            onMouseLeave={() => onHoverKm?.(null)}
          >
            <CartesianGrid stroke="var(--border)" vertical={false} />
            <XAxis
              dataKey={x}
              type="number"
              domain={[0, end]}
              {...(x === "sec"
                ? { ticks: timeTicks(0, end), tickFormatter: timeTick }
                : { tickFormatter: (v: number) => `${v.toFixed(0)} km` })}
              stroke="var(--muted-foreground)"
              fontSize={11}
              minTickGap={30}
            />
            <YAxis
              domain={["dataMin - 20", "dataMax + 20"]}
              stroke="var(--muted-foreground)"
              fontSize={11}
              tickFormatter={(v: number) => `${Math.round(v)}`}
            />
            <Tooltip
              contentStyle={{
                background: "var(--popover)",
                border: "1px solid var(--border)",
                borderRadius: 8,
              }}
              labelFormatter={(v) =>
                x === "sec" ? formatClock(Number(v)) : `${Number(v).toFixed(1)} km`
              }
              formatter={(v) => [`${Math.round(Number(v))} m`, t("Altitude", "Altitudine")]}
            />
            {climbs.map((c, i) => (
              <ReferenceArea
                key={i}
                x1={at(c.startKm)}
                x2={at(c.endKm)}
                fill={CAT_COLOR[c.category]}
                fillOpacity={highlight === i ? 0.5 : 0.22}
                stroke={highlight === i ? CAT_COLOR[c.category] : undefined}
                ifOverflow="hidden"
              />
            ))}
            {selection && (
              <ReferenceArea
                x1={at(selection[0])}
                x2={at(selection[1])}
                fill="var(--primary)"
                fillOpacity={0.3}
                stroke="var(--primary)"
                ifOverflow="hidden"
              />
            )}
            <Area
              type="monotone"
              dataKey="alt"
              stroke="var(--fitness)"
              fill="var(--fitness)"
              fillOpacity={0.12}
              strokeWidth={1.5}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}

// One horizontal slice of the tree per day (or week). Every slice is a full-width button, so a tap
// never has to hit a twig. Drawing stays inside each slice, so off-screen slices can skip painting.
import { parseISO } from "date-fns";
import { useId, type CSSProperties, type ReactNode } from "react";
import {
  BaldEagle,
  Bird,
  BIRD_KINDS,
  Blossom,
  Dormouse,
  DORMOUSE_BOX,
  EAGLE_BOX,
  Hummingbird,
  HUMMINGBIRD_BOX,
  Leopard,
  LEOPARD_BOX,
  Owl,
  OWL_BOX,
  Sloth,
  SLOTH_BOX,
  Squirrel,
  SQUIRREL_BOX,
} from "./Critters";
import { dayHeight, LANE, MONTH_H, REST_STEP, restHeight, WEEK_H } from "./geometry";
import { KINDS } from "@/lib/activity-kind";
import type { OffKind } from "@/lib/intervals";
import { FOCUS_LABEL, type Focus } from "@/lib/races";
import { formatDuration } from "@/lib/training";
import {
  leafSpots,
  LEVEL_COLOR,
  perchOrder,
  perchSpots,
  rng,
  seedOf,
  type Chapter,
  type TreeBranch,
  type TrunkEdge,
  type TreeDay,
  type TreeWeek,
  weekRange,
} from "@/lib/tree";
import { format, t } from "@/lib/i18n";
import { HangingMonkey, monkeyOf } from "./Monkeys";

const slice = (h: number): CSSProperties => ({
  height: h,
  contentVisibility: "auto",
  containIntrinsicSize: `auto ${h}px`,
});

const SPILL = (h: number): CSSProperties => ({ height: h, position: "relative", zIndex: 1 });
/** An svg that may draw past its box. */
const SPILL_SVG: CSSProperties = { overflow: "visible" };

function Slice({
  h,
  label,
  onOpen,
  spill,
  children,
}: {
  h: number;
  label: string;
  onOpen: () => void;
  /** Something hangs out of the row (a monkey): no paint clipping, and drawn over the row below. */
  spill?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={label}
      className="block w-full rounded-lg transition-colors hover:bg-secondary/30 focus-visible:bg-secondary/40 focus-visible:outline-none"
      style={spill ? SPILL(h) : slice(h)}
    >
      {children}
    </button>
  );
}

const barkFill = (tint: string | undefined) =>
  tint ? `color-mix(in oklab, var(--bark) 72%, ${tint})` : "var(--bark)";

/**
 * One piece of trunk. Its edges are Hermite curves that leave and arrive with the slopes shared with
 * the neighbouring pieces, so the whole trunk reads as one smooth outline; a different tint below
 * fades in down the piece instead of changing at the seam.
 */
export function Bark({
  cx,
  edge,
  tint,
  tintBelow = tint,
}: {
  cx: number;
  edge: TrunkEdge;
  tint?: string | undefined;
  tintBelow?: string | undefined;
}) {
  const id = useId();
  const { h, top, bottom, slopeTop, slopeBottom } = edge;
  // x of the start, both controls and the end of one edge; `inset` moves it inward, `scale` toward the middle.
  const side = (sgn: 1 | -1, inset = 0, scale = 1) => {
    const x0 = cx + sgn * ((top * scale) / 2 - inset);
    const x3 = cx + sgn * ((bottom * scale) / 2 - inset);
    return [
      x0,
      x0 + (sgn * slopeTop * scale * h) / 6,
      x3 - (sgn * slopeBottom * scale * h) / 6,
      x3,
    ] as const;
  };
  const down = ([x0, c1, c2, x3]: readonly number[]) =>
    `M${x0},0 C${c1},${h / 3} ${c2},${(2 * h) / 3} ${x3},${h}`;
  const [l0, l1, l2, l3] = side(-1);
  const [r0, r1, r2, r3] = side(1);
  const fade = tint !== tintBelow;
  return (
    <>
      {fade && (
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="40%" stopColor={barkFill(tint)} />
            <stop offset="100%" stopColor={barkFill(tintBelow)} />
          </linearGradient>
        </defs>
      )}
      <path
        d={`M${l0},0 L${r0},0 C${r1},${h / 3} ${r2},${(2 * h) / 3} ${r3},${h} L${l3},${h} C${l2},${(2 * h) / 3} ${l1},${h / 3} ${l0},0 Z`}
        fill={fade ? `url(#${CSS.escape(id)})` : barkFill(tint)}
      />
      <path
        d={down(side(-1, 0, 0.24))}
        fill="none"
        stroke="var(--scene-background)"
        strokeOpacity={0.18}
      />
      {/* Shaded left edge and lit right edge give the trunk volume, so its width reads at a glance. */}
      <path d={down(side(-1, 1))} fill="none" stroke="black" strokeOpacity={0.35} strokeWidth={2} />
      <path
        d={down(side(1, 1))}
        fill="none"
        stroke="var(--birch)"
        strokeOpacity={0.3}
        strokeWidth={1.5}
      />
    </>
  );
}

/** Ill or injured: a knot in the bark, a small brown elliptical spiral. */
function Knot({
  cx,
  trunk,
  y,
  side,
  room,
}: {
  cx: number;
  trunk: number;
  y: number;
  side: -1 | 1;
  /** Height available in px, so the knot never spills out of its row. */
  room: number;
}) {
  const r = Math.max(3, Math.min(7, trunk * 0.22));
  // Taller than wide, like a knot stretched by the grain.
  const stretch = Math.max(1, Math.min(1.7, (room / 2 - 1) / r));
  const x = cx + side * Math.max(0, trunk / 2 - r * 1.8);
  // Two turns outward from the centre.
  const points = Array.from({ length: 41 }, (_, i) => {
    const a = (i / 40) * 4 * Math.PI;
    const d = (r * i) / 40;
    return `${(x + Math.cos(a) * d).toFixed(1)},${(y + Math.sin(a) * d * stretch).toFixed(1)}`;
  }).join(" ");
  return (
    <polyline
      points={points}
      fill="none"
      stroke="color-mix(in oklab, var(--bark) 75%, black)"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

/** Consecutive off days in a rest run as [first index, length]: one knot each, not one per day. */
function offRuns(days: TreeDay[]): [number, number][] {
  const runs: [number, number][] = [];
  days.forEach((d, i) => {
    if (!d.off) return;
    const prev = runs[runs.length - 1];
    if (prev && prev[0] + prev[1] === i) prev[1]++;
    else runs.push([i, 1]);
  });
  return runs;
}

/** "3 days sick", for labels. */
function offWord(n: number, kind: OffKind): string {
  return kind === "SICK"
    ? n === 1
      ? t("sick", "malattia")
      : t(`${n} days sick`, `${n} giorni di malattia`)
    : n === 1
      ? t("injured", "infortunio")
      : t(`${n} days injured`, `${n} giorni di infortunio`);
}

/** Leaf colour: the activity's intensity, or a muted kind colour when there's no power data. */
const leafColor = (b: TreeBranch) =>
  b.intensity
    ? LEVEL_COLOR[b.intensity - 1]!
    : `color-mix(in oklab, ${KINDS[b.kind].color} 55%, var(--muted-foreground))`;

/** Leaves spread over the outer part of a curve, alternating sides; how many is the sport's (`TREE_SCALE`). */
export function Leaves({
  b,
  at,
  from,
  size,
  opened = 2,
}: {
  b: TreeBranch;
  at: (t: number) => readonly [number, number];
  from: number;
  size: number;
  /** How far along the branch (0–1) the growing tip has been: each leaf opens just behind it. */
  opened?: number;
}) {
  const r = rng(b.seed);
  const fill = leafColor(b);
  return (
    <>
      {leafSpots(b.leaves, from).map((t, i) => {
        const [x, y] = at(t);
        const off = (i % 2 ? 1 : -1) * (2 + r() * size);
        const opacity = 0.75 + r() * 0.2;
        const angle = b.side * (20 + r() * 50) * (off > 0 ? 1 : -1);
        const open = 1 - (1 - Math.min(1, Math.max(0, (opened - t) / 0.22))) ** 3;
        if (open <= 0) return null;
        return (
          <ellipse
            key={i}
            cx={x}
            cy={y + off}
            rx={size * open}
            ry={size * 0.53 * open}
            fill={fill}
            opacity={opacity}
            transform={`rotate(${angle} ${x} ${y + off})`}
          />
        );
      })}
    </>
  );
}

/** Most birds drawn on one branch; more would hide it. */
const MAX_BIRDS = 8;

/** Size of a bird on a daily branch with room to spare (the drawing is about 16 units wide). */
const BIRD_SCALE = 1.6;

/**
 * A branch's guardians that sit on top of it: the squirrel on the longest ride ever, the owl on the ride with the most
 * climbing, and two keepers of power records, the bald eagle (max power) and the leopard asleep along it (20 min).
 * The other keepers live elsewhere on the tree: see `Keepers`.
 */
const guardiansOf = (b: TreeBranch) =>
  [
    b.longest && ({ kind: "squirrel", box: SQUIRREL_BOX } as const),
    b.mostClimbing && ({ kind: "owl", box: OWL_BOX } as const),
    b.keepers.includes("eagle") && ({ kind: "eagle", box: EAGLE_BOX } as const),
    b.keepers.includes("leopard") && ({ kind: "leopard", box: LEOPARD_BOX } as const),
  ].filter((g) => !!g);

type GuardianKind = ReturnType<typeof guardiansOf>[number]["kind"];

function Guardian({
  kind,
  x,
  y,
  side,
  s,
}: {
  kind: GuardianKind;
  x: number;
  y: number;
  side: -1 | 1;
  s: number;
}) {
  switch (kind) {
    case "squirrel":
      return <Squirrel x={x} y={y} side={side} s={s} />;
    case "owl":
      return <Owl x={x} y={y} s={s} />;
    case "eagle":
      return <BaldEagle x={x} y={y} side={side} s={s} />;
    case "leopard":
      return <Leopard x={x} y={y} side={side} s={s} />;
  }
}

/** Where along the branch the sloth may hang, best first: out where the branch has risen most. */
const SLOTH_SPOTS = [0.8, 0.68, 0.56, 0.44];

/** Smallest a keeper gets to fit its room, as a share of its drawing. */
const KEEPER_MIN = 0.55;
const clampScale = (s: number) => Math.max(KEEPER_MIN, Math.min(GUARDIAN_SCALE, s));

/** The sloth hanging under the branch by its claws, as big as the room left below in the row. */
function HangingSloth({ x, y, side, rowH }: { x: number; y: number; side: -1 | 1; rowH: number }) {
  return <Sloth x={x} y={y} side={side} s={clampScale((rowH - y - 1) / SLOTH_BOX.h)} />;
}

/** Room between a branch's tip and the hummingbird's beak, in px. */
const HOVER_GAP = 3;

/**
 * The hummingbird hovering just past the tip of the branch, turned to the tree. On a narrow screen it shrinks, and
 * when even that doesn't fit it comes in over the tip so it stays on screen.
 */
function HoveringHummingbird({
  tip,
  side,
  w,
  rowH,
}: {
  tip: readonly [number, number];
  side: -1 | 1;
  w: number;
  rowH: number;
}) {
  const [tx, ty] = tip;
  const { ahead, back, up, down } = HUMMINGBIRD_BOX;
  // Its body at the tip's height: the origin sits 6 units under the body.
  const lift = 6;
  const room = (side > 0 ? w - tx : tx) - 1;
  const fitsHigh = (ty - 1) / (up - lift);
  const fitsLow = (rowH - 1 - ty) / (lift + down);
  const s = clampScale(Math.min((room - HOVER_GAP) / (ahead + back), fitsHigh, fitsLow));
  const wanted = tx + side * (HOVER_GAP + ahead * s);
  const x = side > 0 ? Math.min(wanted, w - 1 - back * s) : Math.max(wanted, 1 + back * s);
  return <Hummingbird x={x} y={ty + lift * s} side={-side as -1 | 1} s={s} />;
}

/** The dormouse in a hole in the trunk, just above where its ride's branch leaves it. */
function TrunkDormouse({
  cx,
  trunk,
  y,
  side,
}: {
  cx: number;
  trunk: number;
  y: number;
  side: -1 | 1;
}) {
  const s = clampScale((trunk * 0.8) / DORMOUSE_BOX.w);
  const top = Math.max(y, DORMOUSE_BOX.up * s + 1);
  return <Dormouse x={cx + side * trunk * 0.12} y={top} s={s} />;
}

/** A bird species for each of a branch's brioches, at random but the same on every render and device. */
export function birdKinds(b: TreeBranch, n: number) {
  const r = rng(seedOf(`${b.id}:birds`));
  return Array.from({ length: n }, () => BIRD_KINDS[Math.floor(r() * BIRD_KINDS.length)]!);
}

/** Size of the squirrel and the owl relative to their drawings (a bit bigger than a bird: they're the records). */
const GUARDIAN_SCALE = 1.45;

/**
 * The branch's animals, sitting on it: its guardians first (a squirrel on the longest ride ever, an owl on the ride
 * with the most climbing), low on the branch where there's headroom, then one bird per brioche on the free stretches
 * left, each a species picked at random from the ride (the same on every render and device).
 */
export function Birds({
  b,
  at,
  length,
  from,
  away = 0,
  rowH,
}: {
  b: TreeBranch;
  at: (t: number) => readonly [number, number];
  length: number;
  from: number;
  /** The latest birds, still on their way here. */
  away?: number;
  /** The row's height, for the room under the branch; without it, the sloth stays out. */
  rowH?: number | undefined;
}) {
  const { guardians, seats, sloth } = seatsOf(b, at, length, from);
  return (
    <>
      {sloth && rowH != null && <HangingSloth x={sloth.x} y={sloth.y} side={b.side} rowH={rowH} />}
      {guardians}
      {seats.slice(0, Math.max(0, seats.length - away)).map((s, i) => (
        <Bird key={i} x={s.x} y={s.y} side={b.side} s={s.scale} kind={s.kind} />
      ))}
    </>
  );
}

/**
 * Where a branch's animals sit. Birds come in the order they arrived, each keeping its place and its species when
 * another one lands.
 */
export function seatsOf(
  b: TreeBranch,
  at: (t: number) => readonly [number, number],
  length: number,
  from: number,
) {
  const n = Math.min(b.brioches, MAX_BIRDS);
  // On a short branch (a phone, a short ride) birds shrink a little so they fit side by side, down to 2/3 size.
  const scale = Math.max(
    BIRD_SCALE * 0.65,
    Math.min(BIRD_SCALE, (length * 0.8) / (Math.max(1, n) * 16 * 1.1)),
  );
  const taken: { t: number; w: number }[] = [];
  const guardians: ReactNode[] = [];
  for (const g of guardiansOf(b)) {
    const [t] = perchSpots(1, b.leaves, from, length, g.box.w * GUARDIAN_SCALE, {
      taken,
      upTo: 0.55,
    });
    if (t == null) continue;
    const [x, y] = at(t);
    const feet = y - b.thickness / 2;
    // Never taller than the room above the branch in this row (rows clip what sticks out), nor longer than the branch.
    const s = Math.max(
      0.6,
      Math.min(GUARDIAN_SCALE, (feet - 1) / g.box.h, (length * 0.8) / g.box.w),
    );
    taken.push({ t, w: g.box.w * s });
    guardians.push(<Guardian key={g.kind} kind={g.kind} x={x} y={feet} side={b.side} s={s} />);
  }
  // The sloth hangs underneath, out where the branch has risen and leaves it the most room below; its claws over the
  // top keep that stretch clear of birds. Leaves don't matter to it: it hangs among them.
  let sloth: { x: number; y: number } | null = null;
  if (b.keepers.includes("sloth")) {
    const w = SLOTH_BOX.w * GUARDIAN_SCALE;
    const t =
      SLOTH_SPOTS.find((c) => taken.every((o) => Math.abs(o.t - c) * length > (o.w + w) / 2)) ??
      SLOTH_SPOTS[0]!;
    const [x, y] = at(t);
    taken.push({ t, w });
    sloth = { x, y: y - b.thickness / 2 + 0.8 };
  }
  const spots = perchOrder(n, b.leaves, from, length, 16 * scale, { taken });
  const kinds = birdKinds(b, spots.length);
  const seats = spots.map((t, i) => {
    const [x, y] = at(t);
    return { x, y: y - b.thickness / 2, scale, kind: kinds[i]! };
  });
  return { guardians, seats, sloth };
}

/** The flowers a ride ridden during a bloom keeps on its branch. */
export function BranchBlossoms({
  b,
  at,
  from,
  size,
  count,
  opened = 2,
}: {
  b: TreeBranch;
  at: (t: number) => readonly [number, number];
  from: number;
  size: number;
  count: number;
  opened?: number;
}) {
  const r = rng(seedOf(`${b.id}:blossoms`));
  return (
    <>
      {Array.from({ length: count }, (_, i) => {
        const along = from + ((1 - from) * (i + 0.5)) / count;
        const [x, y] = at(along);
        const white = r() >= 0.6;
        const open = Math.min(1, Math.max(0, (opened - along) / 0.22));
        return <Blossom key={i} x={x} y={y + (i % 2 ? 3.5 : -3.5)} s={size * open} white={white} />;
      })}
    </>
  );
}

/** A green shoot on the old wood, where the tree came back from a long gap. `at`: seconds since it burst. */
export function ReturnShoot({
  x,
  y,
  side,
  scale = 1,
  at = 9,
}: {
  x: number;
  y: number;
  side: -1 | 1;
  scale?: number;
  at?: number;
}) {
  const ease = (v: number) => 1 - (1 - Math.min(1, Math.max(0, v))) ** 3;
  const p = ease(at / 0.75);
  if (p <= 0) return null;
  const [ex, ey] = [24 * p, -20 * p];
  const [qx, qy] = [14 * p, -2 * p];
  const on = (k: number) =>
    [2 * (1 - k) * k * qx + k * k * ex, 2 * (1 - k) * k * qy + k * k * ey] as const;
  return (
    <g transform={`translate(${x} ${y}) scale(${side * scale} ${scale})`}>
      <path
        d={`M0,0 Q${qx},${qy} ${ex},${ey}`}
        fill="none"
        stroke="var(--spring)"
        strokeWidth={1.8}
        strokeLinecap="round"
      />
      {[0.55, 0.8, 1].map((k, i) => {
        const [lx, ly] = on(k);
        const open = ease((at - 0.25 - i * 0.1) / 0.45);
        return (
          <g
            key={i}
            transform={`translate(${lx} ${ly}) rotate(${[-80, 10, -30][i]}) scale(${open})`}
          >
            <ellipse cx={4} rx={4.4} ry={1.9} fill="var(--spring)" />
          </g>
        );
      })}
    </g>
  );
}

/** What's held back on the tree while it arrives, drawn over it by components/tree/Arrivals. */
export type Held = {
  /** The ride whose sap is climbing: no branch or label until it has grown. */
  ride: string | null;
  /** The day whose return shoot is still to burst. */
  shootDay: string | null;
  /** Ride id → birds still flying in. */
  birds: Record<string, number>;
};

const quad =
  (x0: number, y0: number, qx: number, qy: number, x1: number, y1: number) => (t: number) =>
    [
      (1 - t) ** 2 * x0 + 2 * (1 - t) * t * qx + t * t * x1,
      (1 - t) ** 2 * y0 + 2 * (1 - t) * t * qy + t * t * y1,
    ] as const;

const cubic = (pts: readonly (readonly [number, number])[]) => (t: number) => {
  const u = 1 - t;
  const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return [
    w.reduce((a, k, i) => a + k * pts[i]![0], 0),
    w.reduce((a, k, i) => a + k * pts[i]![1], 0),
  ] as const;
};

/**
 * A daily branch's curve, shared by the row that draws it and the sap that grows it. A branch with a monkey on it is
 * bowed by the weight: it leaves the trunk the same way, arches over and droops to the tip the monkey hangs from.
 */
export function branchCurve(b: TreeBranch, cx: number, trunk: number, y0: number) {
  const reach = Math.max(18, Math.min(cx - trunk / 2 - 14, 200) * b.length);
  const rise = Math.min(y0 - 10, reach * (0.2 + b.seed * 0.2));
  const x0 = cx + b.side * (trunk / 2 - 1);
  if (b.monkey) {
    const X = (f: number) => x0 + b.side * reach * f;
    const Y = (f: number) => y0 - rise * f;
    const pts = [
      [x0, y0],
      [X(0.4), Y(1.1)],
      [X(0.8), Y(1.05)],
      [X(0.94), Y(0.45)],
    ] as const;
    return {
      d: `M${x0},${y0} C${pts
        .slice(1)
        .map((p) => p.join(","))
        .join(" ")}`,
      at: cubic(pts),
      length: reach,
    };
  }
  const [qx, qy] = [x0 + b.side * reach * 0.55, y0 - rise * 0.1];
  const [x1, y1] = [x0 + b.side * reach, y0 - rise];
  return {
    d: `M${x0},${y0} Q${qx},${qy} ${x1},${y1}`,
    at: quad(x0, y0, qx, qy, x1, y1),
    length: Math.hypot(x1 - x0, y1 - y0),
  };
}

/** The monkey's size on a ride's branch; it hangs into the row below (`Slice`'s `spill`). */
const MONKEY_SCALE = 1.2;
/** Bigger on a week's twig, or the old wood of the bough dwarfs it. */
const TWIG_MONKEY_SCALE = 1.9;

export const BRANCH_LEAVES_FROM = 0.4;
export const BRANCH_LEAF = 4.2;
export const BRANCH_BLOSSOMS = { count: 7, size: 1.7, from: 0.3 };
export { YOUNG_WOOD };

/** Above the branch's start, the dormouse's hole in the trunk: px. */
const HOLE_ABOVE = 15;

function Branch({
  b,
  cx,
  trunk,
  y0,
  w,
  rowH,
  away,
  bloomed,
}: {
  b: TreeBranch;
  cx: number;
  trunk: number;
  y0: number;
  w: number;
  rowH: number;
  away: number;
  bloomed: boolean;
}) {
  const { d, at, length } = branchCurve(b, cx, trunk, y0);
  return (
    <g>
      {b.keepers.includes("dormouse") && (
        <TrunkDormouse cx={cx} trunk={trunk} y={y0 - HOLE_ABOVE} side={b.side} />
      )}
      <path d={d} fill="none" stroke={YOUNG_WOOD} strokeWidth={b.thickness} strokeLinecap="round" />
      <Leaves b={b} at={at} from={BRANCH_LEAVES_FROM} size={BRANCH_LEAF} />
      {bloomed && <BranchBlossoms b={b} at={at} {...BRANCH_BLOSSOMS} />}
      <Birds b={b} at={at} length={length} from={BRANCH_LEAVES_FROM} away={away} rowH={rowH} />
      {b.keepers.includes("hummingbird") && (
        <HoveringHummingbird tip={at(1)} side={b.side} w={w} rowH={rowH} />
      )}
      {b.monkey && <BranchMonkey b={b} tip={at(1)} s={MONKEY_SCALE} />}
    </g>
  );
}

/** The ride's monkey, hanging from the tip and turned to the trunk. */
function BranchMonkey({ b, tip, s }: { b: TreeBranch; tip: readonly [number, number]; s: number }) {
  return <HangingMonkey sp={monkeyOf(b)} x={tip[0]} y={tip[1]} side={-b.side as -1 | 1} s={s} />;
}

/** Text on the side opposite the branch, so labels and leaves never collide. */
export function Label({
  cx,
  trunk,
  side,
  y,
  title,
  sub,
}: {
  cx: number;
  trunk: number;
  side: -1 | 1;
  y: number;
  title: string;
  sub: string;
}) {
  const x = cx - side * (trunk / 2 + 10);
  const room = Math.floor((cx - trunk / 2 - 18) / 7.4);
  const t = title.length > room ? `${title.slice(0, Math.max(4, room - 1))}…` : title;
  // The second line is monospace: drop its least important trailing parts until it fits.
  const parts = sub.split(" · ");
  while (parts.length > 1 && parts.join(" · ").length * 6.8 > cx - trunk / 2 - 14) parts.pop();
  const anchor = side > 0 ? "end" : "start";
  return (
    <>
      <text x={x} y={y - 4} textAnchor={anchor} fontSize={13} fill="var(--foreground)">
        {t}
      </text>
      <text
        x={x}
        y={y + 11}
        textAnchor={anchor}
        fontSize={11}
        fill="var(--muted-foreground)"
        className="stat-num"
      >
        {parts.join(" · ")}
      </text>
    </>
  );
}

/** A daily branch's two lines of text. */
export function branchLabel(day: TreeDay, b: TreeBranch, quiet: boolean) {
  return [
    format(parseISO(day.date), "EEE d"),
    formatDuration(b.minutes * 60),
    b.climb >= 50 ? `${Math.round(b.climb)} m` : null,
    b.load && !quiet ? String(Math.round(b.load)) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function DayRow({
  day,
  edge,
  w,
  quiet,
  held,
  bloomed,
  onOpen,
}: {
  day: TreeDay;
  edge: TrunkEdge;
  w: number;
  /** Quiet tree: no load numbers. */
  quiet: boolean;
  held?: Held | null | undefined;
  /** Rides ridden during a bloom. */
  bloomed?: Set<string> | undefined;
  onOpen: () => void;
}) {
  const cx = w / 2;
  const h = dayHeight(day.branches.length);
  const spill = day.branches.some((b) => b.monkey);
  return (
    <Slice
      h={h}
      label={`${format(parseISO(day.date), "EEEE d MMMM")}: ${day.branches.map((b) => b.name).join(", ")}`}
      onOpen={onOpen}
      spill={spill}
    >
      <svg className="block" width={w} height={h} aria-hidden style={spill ? SPILL_SVG : undefined}>
        <Bark cx={cx} edge={edge} />
        {day.off && <Knot cx={cx} trunk={day.trunk} y={h / 2} side={day.budSide} room={h} />}
        {day.branches.map((b, i) => {
          const y0 = LANE * (day.branches.length - i) - 8; // later rides sit higher
          if (held?.ride === b.id) return <g key={b.id} data-branch={b.id} data-y0={y0} />;
          return (
            <g key={b.id} data-branch={b.id} data-y0={y0}>
              <Branch
                b={b}
                cx={cx}
                trunk={day.trunk}
                y0={y0}
                w={w}
                rowH={h}
                away={held?.birds[b.id] ?? 0}
                bloomed={!!bloomed?.has(b.id)}
              />
              <Label
                cx={cx}
                trunk={day.trunk}
                side={b.side}
                y={y0 - 14}
                title={b.name}
                sub={branchLabel(day, b, quiet)}
              />
            </g>
          );
        })}
      </svg>
    </Slice>
  );
}

/** A run of consecutive rest days: bare bark with a bud per day. */
export function RestRow({
  days,
  edge,
  w,
  shoot,
  heldShoot,
  onOpen,
}: {
  days: TreeDay[];
  edge: TrunkEdge;
  w: number;
  /** A green shoot on these days' wood: the tree came back from a long gap just above. */
  shoot?: boolean | undefined;
  heldShoot?: boolean | undefined;
  onOpen: () => void;
}) {
  const cx = w / 2;
  const h = restHeight(days.length);
  const first = days[days.length - 1]!.date;
  const last = days[0]!.date;
  const off = days.every((d) => d.off) ? days[0]!.off : null;
  const cross = days.flatMap((d) => d.sprouts);
  const label = cross.length
    ? `${format(parseISO(first), "d MMM")}${days.length > 1 ? `–${format(parseISO(last), "d MMM")}` : ""}: ${cross.map((x) => x.name).join(", ")}`
    : off
      ? `${format(parseISO(first), "d MMM")}${days.length > 1 ? `–${format(parseISO(last), "d MMM")}` : ""}: ${offWord(days.length, off)}`
      : days.length === 1
        ? `${format(parseISO(last), "EEEE d MMMM")}: ${t("rest", "riposo")}`
        : t(
            `${days.length} rest days, ${format(parseISO(first), "d MMM")} to ${format(parseISO(last), "d MMM")}`,
            `${days.length} giorni di riposo, dal ${format(parseISO(first), "d MMM")} al ${format(parseISO(last), "d MMM")}`,
          );
  return (
    <Slice h={h} label={label} onOpen={onOpen}>
      <svg className="block" width={w} height={h} aria-hidden>
        <Bark cx={cx} edge={edge} />
        {offRuns(days).map(([i, n]) => (
          <Knot
            key={days[i]!.date}
            cx={cx}
            trunk={days[i]!.trunk}
            y={5 + (i + n / 2) * REST_STEP}
            side={days[i]!.budSide}
            room={n * REST_STEP + 8}
          />
        ))}
        {days.map((d, i) => {
          const x = cx + d.budSide * (d.trunk / 2 + 2.5);
          const y = 5 + i * REST_STEP + REST_STEP / 2;
          // Trained in the garden that day: a sprout in the sport's colour instead of the rest bud.
          if (d.sprouts.length)
            return (
              <Sprout
                key={d.date}
                x={x}
                y={y}
                side={d.budSide}
                color={KINDS[d.sprouts[0]!.kind].color}
              />
            );
          return d.off ? null : (
            <circle key={d.date} cx={x} cy={y} r={2.6} fill="var(--pine)" opacity={0.7} />
          );
        })}
        {shoot && (
          <ShootSpot
            x={cx + -days[0]!.budSide * (days[days.length - 1]!.trunk / 2 - 1)}
            y={h - 4}
            side={-days[0]!.budSide as 1 | -1}
            scale={Math.min(1, (h - 4) / 24)}
            held={heldShoot}
          />
        )}
      </svg>
    </Slice>
  );
}

/** A return shoot, or while it's still to burst just the spot for it, found by the sap on its way up. */
function ShootSpot({
  x,
  y,
  side,
  scale,
  held,
}: {
  x: number;
  y: number;
  side: -1 | 1;
  scale: number;
  held?: boolean | undefined;
}) {
  return (
    <g data-shoot data-x={x} data-y={y} data-side={side} data-scale={scale}>
      {!held && <ReturnShoot x={x} y={y} side={side} scale={scale} />}
    </g>
  );
}

/**
 * A tiny seedling growing out of the bark on a day trained off the bike (it lives in the garden): a stem leaning
 * outward with two leaves in the sport's colour. Fits a rest day's 9 px.
 */
function Sprout({ x, y, side, color }: { x: number; y: number; side: -1 | 1; color: string }) {
  return (
    <g transform={`translate(${x - side * 2} ${y + 3.5}) scale(${side} 1)`}>
      <path
        d="M0,0 C1.4,-1.6 2,-3.4 2.2,-5.6"
        stroke="var(--pine)"
        strokeWidth={0.9}
        strokeLinecap="round"
        fill="none"
      />
      <path
        d="M2.1,-4.6 C0.2,-5.2 -1.4,-6.6 -1.6,-8.2 C0.4,-7.8 1.8,-6.6 2.1,-4.6 Z"
        fill={color}
      />
      <path d="M2.2,-5.2 C3.4,-6.8 5.2,-7.6 6.8,-7.2 C6,-5.6 4.2,-4.8 2.2,-5.2 Z" fill={color} />
    </g>
  );
}

/** Month boundary: a faint ring in the bark and the month name. */
export function MonthRow({
  month,
  edge,
  w,
  ctl,
  chapter,
  fadeFrom = chapter,
  onOpen,
}: {
  /** Tapping the month's name; only on your own tree. */
  onOpen?: (() => void) | undefined;
  month: string;
  edge: TrunkEdge;
  w: number;
  /** Chapter of the week below, so the bark keeps its colour across the month mark. */
  chapter?: Chapter | undefined;
  /** Chapter of the bark above, when it differs (the recent days are plain bark). */
  fadeFrom?: Chapter | undefined;
  /** Fitness here, written beside the trunk so its width has a number. */
  ctl?: number | null | undefined;
}) {
  const cx = w / 2;
  return (
    <div style={{ ...slice(MONTH_H), position: "relative" }}>
      {onOpen && (
        <button
          type="button"
          onClick={onOpen}
          aria-label={month}
          className="absolute left-0 top-[-7px] z-10 h-11"
          style={{ width: Math.max(0, cx - 4) }}
        />
      )}
      <svg className="block" width={w} height={MONTH_H} aria-hidden>
        <Bark
          cx={cx}
          edge={edge}
          tint={fadeFrom && CHAPTER_TINT[fadeFrom]}
          tintBelow={chapter && CHAPTER_TINT[chapter]}
        />
        <line
          x1={cx - (edge.top + edge.bottom) / 4}
          y1={15}
          x2={cx + (edge.top + edge.bottom) / 4}
          y2={15}
          stroke="var(--scene-background)"
          strokeOpacity={0.3}
          strokeWidth={1.5}
        />
        <text x={8} y={20} fontSize={11} letterSpacing="0.14em" fill="var(--muted-foreground)">
          {month.toUpperCase()}
        </text>
        {ctl != null && (
          <text
            x={w - 8}
            y={20}
            textAnchor="end"
            fontSize={11}
            fill="var(--fitness)"
            className="stat-num"
          >
            {t("fitness", "fitness")} {Math.round(ctl)}
          </text>
        )}
      </svg>
    </div>
  );
}

// The bark is the same brown all the way down: a build or rest chapter shows in its label, never in the wood.
const CHAPTER_TINT = {
  build: "var(--bark)",
  steady: "var(--bark)",
  rest: "var(--bark)",
} as const;

/**
 * A week: one bough of older wood (trunk colour, straight) — length from the week's time, thickness
 * from its load — with a twig per activity, each carrying its own climbing leaves in its intensity.
 */
export function WeekRow({
  week,
  edge,
  w,
  quiet,
  block,
  olderChapter,
  bloomed,
  shoot,
  heldShoot,
  onOpen,
}: {
  week: TreeWeek;
  edge: TrunkEdge;
  w: number;
  /** Quiet tree: no load numbers. */
  quiet: boolean;
  /** A training block started this week. */
  block?: Focus | undefined;
  /** Chapter of the week underneath, so the bark colour blends into it. */
  olderChapter: TreeWeek["chapter"] | undefined;
  /** Rides ridden during a bloom. */
  bloomed?: Set<string> | undefined;
  /** A green shoot on this week's wood: the tree came back from a long gap here. */
  shoot?: boolean | undefined;
  heldShoot?: boolean | undefined;
  onOpen: () => void;
}) {
  const cx = w / 2;
  const chapterStart = olderChapter !== week.chapter;
  const weekSpill = week.twigs.some((t) => t.monkey);
  const sub = [
    // First, so it's the last part dropped when the line is too long.
    block ? t(`${FOCUS_LABEL[block]} block`, `blocco ${FOCUS_LABEL[block]}`) : null,
    formatDuration(week.minutes * 60),
    week.climb >= 50 ? `${Math.round(week.climb)} m` : null,
    quiet ? null : String(Math.round(week.load)),
    chapterStart && week.chapter !== "steady"
      ? week.chapter === "build"
        ? t("building", "carico")
        : t("recovery", "scarico")
      : null,
  ];
  return (
    <Slice
      h={WEEK_H}
      label={t(
        `Week ${weekRange(week.start, week.end)}: ${week.count} ${week.count === 1 ? "activity" : "activities"}`,
        `Settimana ${weekRange(week.start, week.end)}: ${week.count} attività`,
      )}
      onOpen={onOpen}
      spill={weekSpill}
    >
      <svg
        className="block"
        width={w}
        height={WEEK_H}
        aria-hidden
        style={weekSpill ? SPILL_SVG : undefined}
      >
        <Bark
          cx={cx}
          edge={edge}
          tint={CHAPTER_TINT[week.chapter]}
          tintBelow={olderChapter ? CHAPTER_TINT[olderChapter] : CHAPTER_TINT[week.chapter]}
        />
        {week.count > 0 && <Bough week={week} cx={cx} bloomed={bloomed} />}
        {shoot && (
          <ShootSpot
            x={cx + week.side * (week.trunk / 2 - 1)}
            y={WEEK_H * 0.42}
            side={week.side}
            scale={0.8}
            held={heldShoot}
          />
        )}
        {week.off && (
          <Knot cx={cx} trunk={week.trunk} y={WEEK_H * 0.4} side={week.side} room={WEEK_H * 0.8} />
        )}
        <Label
          cx={cx}
          trunk={week.trunk}
          side={week.side}
          y={WEEK_H / 2}
          title={weekRange(week.start, week.end)}
          sub={
            week.count
              ? sub.filter(Boolean).join(" · ")
              : week.crossMinutes > 0
                ? t(
                    `${formatDuration(week.crossMinutes * 60)} in the garden`,
                    `${formatDuration(week.crossMinutes * 60)} nell'orto`,
                  )
                : week.off
                  ? offWord(week.off.days, week.off.kind)
                  : t("recovery week", "settimana di scarico")
          }
        />
      </svg>
    </Slice>
  );
}

const OLD_WOOD = "color-mix(in oklab, var(--bark) 80%, black)";
/** This week's branches: new growth, a warmer, lighter brown than the old wood of past weeks. */
const YOUNG_WOOD = "color-mix(in oklab, var(--bark) 82%, var(--birch))";

function Bough({
  week,
  cx,
  bloomed,
}: {
  week: TreeWeek;
  cx: number;
  bloomed?: Set<string> | undefined;
}) {
  const side = week.side;
  const y0 = WEEK_H * 0.68;
  const reach = Math.max(
    24,
    Math.min(cx - week.trunk / 2 - 14, 200) * (1 - Math.exp(-week.minutes / 480)),
  );
  const x0 = cx + side * (week.trunk / 2 - 1);
  const x1 = x0 + side * reach;
  const thickness = 2 + Math.min(1, week.load / 900) * 7;
  const n = week.twigs.length;
  // A record ride's guardian sits on the bough itself, on the bare stretch next to the trunk (the twigs start
  // further out), as big as the room above the bough allows.
  const guardians: ReactNode[] = [];
  let along = 2;
  for (const g of week.twigs.flatMap(guardiansOf)) {
    const gs = Math.min(GUARDIAN_SCALE, (y0 - thickness / 2 - 1) / g.box.h);
    const w = g.box.w * gs;
    along += w / 2;
    guardians.push(
      <Guardian
        key={g.kind}
        kind={g.kind}
        x={x0 + side * along}
        y={y0 - (3 * along) / reach - thickness / 2}
        side={side}
        s={gs}
      />,
    );
    along += w / 2 + 2;
  }
  // The other keepers of the week's rides: the sloth under the bare stretch, the hummingbird past the tip, the dormouse
  // in the trunk.
  const keepers = new Set(week.twigs.flatMap((t) => t.keepers));
  return (
    <g>
      {keepers.has("dormouse") && (
        <TrunkDormouse cx={cx} trunk={week.trunk} y={y0 - HOLE_ABOVE + 2} side={side} />
      )}
      <path
        d={`M${x0},${y0} L${x1},${y0 - 3}`}
        stroke={OLD_WOOD}
        strokeWidth={thickness}
        strokeLinecap="round"
      />
      {keepers.has("sloth") && (
        <HangingSloth
          x={x0 + side * Math.max(12, reach * 0.18)}
          y={y0 - thickness / 2 + 0.8}
          side={side}
          rowH={WEEK_H}
        />
      )}
      {keepers.has("hummingbird") && (
        <HoveringHummingbird tip={[x1, y0 - 3]} side={side} w={cx * 2} rowH={WEEK_H} />
      )}
      {guardians}
      {week.twigs.map((t, j) => {
        // Twigs spread along the outer part of the bough; alternate up (long) and down (short).
        const along = 0.3 + (0.65 * (j + 0.5)) / n;
        const [bx, by] = [x0 + side * reach * along, y0 - 3 * along];
        const up = j % 2 === 0;
        // A monkey's twig is always a long one, so there is wood enough to hang it from.
        const len = (up || t.monkey ? 22 : 11) * (0.45 + 0.55 * t.length);
        // A monkey's twig bows under it: out and up, then down to the tip it hangs from.
        const [tx, ty] = t.monkey
          ? [bx + side * len * 0.75, by - len * 0.15]
          : [bx + side * len * 0.6, by + (up ? -len * 0.8 : len * 0.8)];
        const [qx, qy] = t.monkey ? [bx + side * len * 0.45, by - len * 0.75] : [bx, by];
        const at = (k: number) =>
          [
            (1 - k) ** 2 * bx + 2 * (1 - k) * k * qx + k * k * tx,
            (1 - k) ** 2 * by + 2 * (1 - k) * k * qy + k * k * ty,
          ] as const;
        return (
          <g key={t.id}>
            <path
              d={`M${bx},${by} Q${qx},${qy} ${tx},${ty}`}
              fill="none"
              stroke={OLD_WOOD}
              strokeWidth={1.6}
              strokeLinecap="round"
            />
            <Leaves b={{ ...t, side }} at={at} from={0.2} size={3} />
            {bloomed?.has(t.id) && <BranchBlossoms b={t} at={at} from={0.4} size={1.5} count={2} />}
            {t.brioches > 0 && (
              <Bird x={bx + side * 4} y={by - 1} side={side} s={1.1} kind={birdKinds(t, 1)[0]!} />
            )}
            {t.monkey && <BranchMonkey b={{ ...t, side }} tip={[tx, ty]} s={TWIG_MONKEY_SCALE} />}
          </g>
        );
      })}
    </g>
  );
}

/** The bottom of the tree: where the history begins. */
export function Roots({ trunk, w, since }: { trunk: number; w: number; since: string }) {
  const cx = w / 2;
  const roots = [-1, -0.45, 0.2, 0.7, 1].map((s, i) => {
    const x = cx + s * trunk * 2.2;
    return (
      <path
        key={i}
        d={`M${cx + s * trunk * 0.3},0 Q${cx + s * trunk},28 ${x},${44 + (i % 2) * 10}`}
        fill="none"
        stroke="var(--bark)"
        strokeWidth={Math.max(1.5, trunk / 5)}
        strokeLinecap="round"
        opacity={0.8}
      />
    );
  });
  return (
    <div className="pb-6 text-center">
      <svg className="block" width={w} height={60} aria-hidden>
        {roots}
      </svg>
      <div className="eyebrow">{t("Roots", "Radici")}</div>
      <div className="text-sm text-muted-foreground">
        {t("History begins", "Lo storico inizia il")} {format(parseISO(since), "d MMMM yyyy")}
      </div>
    </div>
  );
}

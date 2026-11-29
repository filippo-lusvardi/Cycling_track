import { useLocalStore } from "@/hooks/use-local-store";
import { CHART_X, type ChartX } from "@/lib/chart-x";

/** Distance or time along the activity's charts: one choice shared by all of them, remembered on this device. */
export function useChartX() {
  const [x, setX] = useLocalStore<ChartX>(CHART_X, "km");
  return [x === "sec" ? "sec" : "km", (v: ChartX) => setX(() => v)] as const;
}

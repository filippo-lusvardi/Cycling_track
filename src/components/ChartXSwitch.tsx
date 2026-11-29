import type { ChartX } from "@/lib/chart-x";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** Small two-way switch, Distance | Time. */
export function ChartXSwitch({
  value,
  onChange,
}: {
  value: ChartX;
  onChange: (v: ChartX) => void;
}) {
  const options: { key: ChartX; label: string }[] = [
    { key: "km", label: t("Distance", "Distanza") },
    { key: "sec", label: t("Time", "Tempo") },
  ];
  return (
    <div
      role="radiogroup"
      aria-label={t("Along", "Asse x")}
      className="inline-flex shrink-0 gap-0.5 rounded-full bg-secondary p-0.5"
    >
      {options.map((o) => (
        <button
          key={o.key}
          type="button"
          role="radio"
          aria-checked={value === o.key}
          onClick={() => onChange(o.key)}
          className={cn(
            "min-h-7 rounded-full px-3 text-xs",
            value === o.key ? "bg-background text-foreground" : "text-muted-foreground",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

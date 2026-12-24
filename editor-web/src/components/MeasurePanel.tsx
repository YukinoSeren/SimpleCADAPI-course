import { useLayoutEffect, useState } from "react";
import { t } from "@/i18n";
import type { MeasurementReading } from "@/lib/inspection-contracts";
import { checkDimension } from "@/lib/measure-check";
import { measurementKey } from "@/lib/measure-selection";
import type { useMeasurementSelection } from "@/lib/useMeasurementSelection";
import { MeasurementSelectionPanel } from "./MeasurementSelectionPanel";
import { Button } from "./ui/button";

type Measurement = ReturnType<typeof useMeasurementSelection>;
type Reading = Extract<MeasurementReading, { status: "ready" }>;

function name(id: string) {
  switch (id) {
    case "vertex_distance": return t("Vertex distance");
    case "edge_length": return t("Edge length");
    case "circle_diameter": return t("Circle diameter");
    case "circle_radius": return t("Circle radius");
    case "circle_center_distance": return t("Center distance");
    case "parallel_plane_distance": return t("Parallel plane distance");
    case "line_angle": return t("Line angle");
    case "plane_angle": return t("Plane angle");
    case "minimum_distance": return t("Minimum distance");
    default: return id;
  }
}

function value(row: Reading) {
  return row.value.toFixed(2) + (row.unit === "mm" ? " mm" : "°");
}

function DimensionCheck({ measured }: { measured: number }) {
  const [design, setDesign] = useState("");
  const [tolerance, setTolerance] = useState("");
  const verdict = checkDimension(measured, design, tolerance);
  const field = "mt-1 w-full border bg-background px-2 py-1 text-sm text-foreground tabular-nums";
  return (
    <div className="grid grid-cols-2 gap-2 border-t pt-2 text-xs">
      <label>{t("Nominal (mm)")}
        <input data-measure-design inputMode="decimal" maxLength={64} className={field} value={design}
          onChange={event => setDesign(event.target.value)} />
      </label>
      <label>{t("Allowed deviation (mm)")}
        <input data-measure-tolerance inputMode="decimal" maxLength={64} className={field} value={tolerance}
          onChange={event => setTolerance(event.target.value)} />
      </label>
      {verdict ? (
        <output data-measure-verdict className="col-span-2 flex flex-wrap items-baseline justify-between gap-1 py-1 tabular-nums">
          <span className="break-all">{t("Deviation")} {verdict.deviation} mm</span>
          <strong className={verdict.pass ? "text-emerald-700 dark:text-emerald-300" : "text-fail"}>
            {verdict.pass ? t("Within tolerance") : t("Out of tolerance")}
          </strong>
        </output>
      ) : design && tolerance && <p className="col-span-2 text-fail">{t("Enter two non-negative decimal values.")}</p>}
    </div>
  );
}

function Readings({ measurement }: { measurement: Measurement }) {
  const { result: { readings, status, error }, draw, notice, state } = measurement;
  const [selected, select] = useState<string | null>(null);
  const valid = readings.filter((row): row is Reading => row.status === "ready");
  const highlighted = valid.find(row => row.id === selected) ?? (valid.length === 1 ? valid[0] : null);
  const label = highlighted ? name(highlighted.id) + "  " + value(highlighted) : "";
  useLayoutEffect(() => draw(highlighted, label), [draw, highlighted, label]);
  const retry = (status === "error" && measurement.result.retryable !== false) ||
    readings.some(row => row.status === "solve_failed" && row.retryable);
  const has = (id: string) => readings.some(row => row.id === id);
  const faces = state.selected.length === 2 && state.selected.every(item => item.kind === "face");
  const angle = valid.find(row => row.id === "plane_angle");
  const check = highlighted && ["vertex_distance", "circle_diameter", "parallel_plane_distance"].includes(highlighted.id);
  if (status === "idle" || status === "waiting") return null;
  return (
    <div className="grid gap-1.5 border-t p-2 text-xs" aria-live="polite">
      {status === "pending" && <p>{t("Waiting for measurement…")}</p>}
      {error && <p className="break-words text-fail">{t(error)}</p>}
      {valid.length > 1 && !highlighted && <p className="text-muted-foreground">{t("Select a reading to show its dimension.")}</p>}
      {readings.map(row => row.status === "ready" ? (
        <button key={row.id} data-reading={row.id} type="button" aria-pressed={row === highlighted}
          className="flex items-center justify-between gap-2 border border-transparent px-2 py-1.5 text-left hover:border-input aria-pressed:border-primary aria-pressed:bg-muted"
          onClick={() => select(row.id)}>
          {name(row.id)} <strong className="whitespace-nowrap font-mono text-sm">{value(row)}</strong>
        </button>
      ) : <p key={row.id} className="break-words text-fail">{name(row.id)} · {row.message}</p>)}
      {retry && <Button data-measure-retry size="sm" variant="outline" onClick={measurement.retry}>{t("Retry measurement")}</Button>}
      {has("edge_length") && !has("circle_diameter") && <p>{t("Select a circular edge to check a diameter.")}</p>}
      {faces && status === "ready" && !has("parallel_plane_distance") && <p>{t("Select two parallel planar faces to check spacing.")}</p>}
      {has("parallel_plane_distance") && angle && angle.value > 1e-12 && <p>{t("Nearly parallel. Measured at mid-face.")}</p>}
      {notice === "clipped" && <p>{t("A measurement anchor is clipped.")}</p>}
      {notice === "assembly" && <p>{t("Measured in the assembled position.")}</p>}
      {check && <DimensionCheck key={highlighted.id} measured={highlighted.value} />}
    </div>
  );
}

export function MeasurePanel({ measurement: m }: { measurement: Measurement }) {
  return (
    <div data-measure-panel className="mt-1 w-64 max-w-full overflow-y-auto rounded-md border bg-background text-foreground shadow-sm">
      {!m.ready ? <p className="p-2 text-xs">{t("Waiting for a queryable model…")}</p> : (
        <>
          <MeasurementSelectionPanel state={m.state} onFilter={m.filter} onHover={m.setHover}
            onChoose={m.choose} onCancelChoices={m.cancelChoices} onClear={m.clear} />
          <Readings key={JSON.stringify(m.state.selected.map(measurementKey))} measurement={m} />
        </>
      )}
    </div>
  );
}

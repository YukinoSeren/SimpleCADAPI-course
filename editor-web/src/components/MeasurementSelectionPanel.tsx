import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import {
  measurementKey, type MeasurementCandidate, type MeasurementFilter, type MeasurementSelection,
} from "@/lib/measure-selection";

type Props = {
  state: MeasurementSelection;
  onFilter: (filter: MeasurementFilter) => void;
  onChoose: (hit: MeasurementCandidate) => void;
  onHover: (hit: MeasurementCandidate | null) => void;
  onCancelChoices: () => void;
  onClear: () => void;
};

export function MeasurementSelectionPanel({ state, onFilter, onChoose, onHover, onCancelChoices, onClear }: Props) {
  return (
    <section aria-label={t("Measurement selection")} className="mt-1 grid w-64 gap-2 rounded-md border bg-background p-2 text-sm shadow-sm">
      <label className="flex items-center justify-between gap-2">
        {t("Next entity")}
        <select
          className="rounded border bg-background px-1"
          value={state.filter}
          onChange={(event) => onFilter(event.target.value as MeasurementFilter)}
        >
          {(["auto", "vertex", "edge", "face"] as const).map((kind) => <option key={kind} value={kind}>{t(kind)}</option>)}
        </select>
      </label>
      <p aria-live="polite" className="text-xs text-muted-foreground">
        {state.rejected ? t("Remove a selected entity before adding another.") :
          state.selected.length === 0 ? t("Pick a vertex, edge, or face.") :
          state.selected.length === 1 && state.selected[0].kind !== "edge" ? t("Pick another entity.") : null}
      </p>
      {state.choices.length > 0 && (
        <div aria-label={t("Measurement candidates")} className="grid max-h-40 gap-1 overflow-auto" onMouseLeave={() => onHover(null)}>
          {state.choices.map((hit, index) => (
            <Button key={measurementKey(hit)} size="sm" variant="outline" className="justify-start"
              onFocus={() => onHover(hit)} onMouseEnter={() => onHover(hit)} onClick={() => onChoose(hit)}>
              {index + 1}. {t(hit.kind)} · {hit.instanceLabel} · {hit.entityId}
            </Button>
          ))}
          <Button size="sm" variant="ghost" onClick={onCancelChoices}>{t("Cancel candidate choice")}</Button>
        </div>
      )}
      {state.selected.map((hit) => (
        <Button key={measurementKey(hit)} size="sm" variant="ghost" className="justify-start"
          onFocus={() => onHover(hit)} onMouseEnter={() => onHover(hit)} onBlur={() => onHover(null)}
          onMouseLeave={() => onHover(null)} onClick={() => onChoose(hit)}>
          {t("Remove")} {t(hit.kind)} · {hit.instanceLabel} · {hit.entityId}
        </Button>
      ))}
      {state.selected.length > 0 && <Button size="sm" variant="outline" onClick={onClear}>{t("Clear measurements")}</Button>}
    </section>
  );
}

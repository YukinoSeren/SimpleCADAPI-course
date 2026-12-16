import { ChevronLeft, ChevronRight, RotateCcw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import type { ExplodeAction } from "@/lib/explode-steps";
import { explodeKeyAction, type ExplodeNotice } from "@/lib/useExplodeSteps";
import type { ExplodeView } from "@/scene/explode-player";

type Props = {
  state: ExplodeView;
  notice: ExplodeNotice | null;
  onRequest: (action: ExplodeAction) => void;
};

/** The viewport's floating card (FloatingPanels). */
const CARD = "border-2 border-primary bg-popover/95 shadow-[4px_4px_0_var(--shadow-hard)] backdrop-blur-sm";

/** The explode steps of the code-mode viewport: previous, next and reset, by pointer or by keys while focused. */
export function ExplodeStepsPanel({ state, notice, onRequest }: Props) {
  if (state.status === "none" && !notice) return null;
  if (state.status !== "ready") {
    // the server's message names the step and path already
    const message = state.status === "unbound"
      ? t("The explode plan does not match the parts on screen: {{error}}", { error: state.error })
      : t("The explode plan was not applied: {{error}}", { error: notice?.error.message ?? "" });
    return (
      <section aria-label={t("Explode steps")} className={`${CARD} max-w-md p-2 text-xs text-muted-foreground`}>
        <p role="status">{message}</p>
      </section>
    );
  }
  const { target, stepCount, phase, label, description, blocked } = state;
  const position = target === 0
    ? t("Assembled {{step}}/{{count}}", { step: target, count: stepCount })
    : t("Step {{step}}/{{count}}", { step: target, count: stepCount });
  return (
    <section
      role="toolbar"
      tabIndex={0}
      aria-label={t("Explode steps")}
      aria-busy={phase === "transition"}
      className={`${CARD} grid w-[min(28rem,100%)] gap-1 p-1.5 text-sm focus-visible:outline-none focus-visible:border-focus`}
      onKeyDown={(event) => {
        const action = blocked ? null : explodeKeyAction(event.key);
        if (!action) return;
        event.preventDefault();
        event.stopPropagation();
        onRequest(action);
      }}
    >
      <div className="flex items-center gap-1">
        <Button size="icon" variant="outline" aria-label={t("Reset explode")} title={t("Reset explode")}
          disabled={blocked || (target === 0 && phase !== "transition")} onClick={() => onRequest("reset")}>
          <RotateCcw />
        </Button>
        <Button size="icon" variant="outline" aria-label={t("Previous step")} title={t("Previous step")}
          disabled={blocked || target === 0} onClick={() => onRequest("previous")}>
          <ChevronLeft />
        </Button>
        <p className="min-w-0 flex-1 truncate px-1 text-center" aria-live="polite" aria-atomic="true">
          <span className="font-semibold tabular-nums">{position}</span>
          {label && <span> · {label}</span>}
        </p>
        <Button size="icon" variant="outline" aria-label={t("Next step")} title={t("Next step")}
          disabled={blocked || target === stepCount} onClick={() => onRequest("next")}>
          <ChevronRight />
        </Button>
      </div>
      {blocked
        ? <p className="text-xs text-muted-foreground">{t("Explode steps wait while another tool is in use.")}</p>
        : description && <p className="text-xs text-muted-foreground">{description}</p>}
    </section>
  );
}

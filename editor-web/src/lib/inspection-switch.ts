import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { SceneView } from "@/scene/scene-view";
import type { InspectionPickReceiver } from "./inspection-contracts";

type Section = {
  pointerId(): number | null;
  cancelDrag(reason: "escape" | "blur" | "pointercancel"): void;
  onKeyDown(event: KeyboardEvent): boolean;
};

type Tool = {
  onEnter?(): void;
  click(event: PointerEvent): void;
  onExit(): void;
  editing?(): boolean;
  cancelChoices?(): boolean;
};
type Owner = Tool & { kind: "measurement" | "annotation" | "ai" };
type KeyEvent = Pick<KeyboardEvent, "key" | "defaultPrevented" | "target" | "preventDefault" | "stopImmediatePropagation">;

function inControl(event: KeyEvent) {
  const target = event.target as Element | null;
  const input = target?.closest?.("input");
  // A section slider keeps focus while dragging. Esc must still reach cancelDrag.
  if (input && !["range", "button", "checkbox", "radio"].includes(input.type)) return true;
  return event.defaultPrevented || target?.closest?.(
    "textarea, select, [contenteditable]:not([contenteditable=false]), .cm-editor, [role=dialog], [role=alertdialog], dialog[open]",
  ) || (typeof document !== "undefined" && document.querySelector("dialog[open], [aria-modal=true]:not([aria-hidden=true])"));
}

function consume(event: KeyEvent) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** One instance per App. Only this owner writes SceneView's single slot.
 * A release function belongs to one activation, even across React effect replays. */
export class InspectionSwitch {
  private view: SceneView | null = null;
  private owner: Owner | null = null;
  private sectionRegistration: { callbacks: Section } | null = null;
  private blocked = false;
  private placingHole = false;
  private cancelled: number | null = null;
  private detach?: () => void;

  get active() { return this.owner?.kind ?? null; }
  private get section() { return this.sectionRegistration?.callbacks; }

  mount(view: SceneView, host: Window = window) {
    this.detach?.();
    this.view = view;
    const canvas = view.engine.domElement;
    host.addEventListener("keydown", this.key, true);
    host.addEventListener("blur", this.blur);
    host.addEventListener("pointercancel", this.cancel, true);
    canvas.addEventListener("pointerdown", this.down, true);
    canvas.addEventListener("pointerup", this.up, true);
    const detach = () => {
      if (this.detach !== detach) return;
      this.detach = undefined;
      this.stop();
      this.sectionRegistration = null;
      this.view = null;
      this.cancelled = null;
      host.removeEventListener("keydown", this.key, true);
      host.removeEventListener("blur", this.blur);
      host.removeEventListener("pointercancel", this.cancel, true);
      canvas.removeEventListener("pointerdown", this.down, true);
      canvas.removeEventListener("pointerup", this.up, true);
    };
    this.detach = detach;
    return detach;
  }

  setBlocked(blocked: boolean, placingHole: boolean) {
    this.blocked = blocked;
    this.placingHole = placingHole;
    if (blocked || placingHole) this.stop();
  }

  // Opening another notebook clears the viewport before loading its new model.
  // Neither click owner may keep a receiver across that boundary.
  sceneChanged() {
    if (!this.view?.engine.nodes.length) this.stop();
  }

  registerSection(callbacks: Section) {
    // A remounted panel may reuse its callbacks. Each cleanup owns only its registration.
    const registration = { callbacks };
    this.sectionRegistration = registration;
    return () => { if (this.sectionRegistration === registration) this.sectionRegistration = null; };
  }

  activateAnnotation(callbacks: { onHit: InspectionPickReceiver; onExit(): void; editing(): boolean }) {
    if (!this.view) return () => {};
    return this.activate({ ...callbacks, kind: "annotation", click: this.view.inspectionHitReceiver(callbacks.onHit) });
  }

  /** Only the explicit Measure button may cancel a pending hole, before calling here. */
  activateAi(callbacks: Tool) {
    return this.activate({ ...callbacks, kind: "ai" });
  }

  activateMeasurement(callbacks: Tool) {
    return this.activate({ ...callbacks, kind: "measurement" });
  }

  private activate(next: Owner) {
    if (!this.view || this.blocked || this.placingHole || this.section?.pointerId() != null) return () => {};
    this.stop();
    this.owner = next;
    next.onEnter?.();
    this.view.setInspectionTool(event => {
      if (this.owner === next && this.section?.pointerId() == null && !next.editing?.()) next.click(event);
    });
    return () => { if (this.owner === next) this.stop(); };
  }

  stop() {
    const previous = this.owner;
    if (!previous) return;
    this.owner = null;
    this.view?.setInspectionTool(null);
    previous.onExit();
  }

  private cancelDrag(reason: Parameters<Section["cancelDrag"]>[0], event?: PointerEvent) {
    const pointer = this.section?.pointerId();
    if (pointer == null || (event && pointer !== event.pointerId)) return;
    this.cancelled = pointer;
    this.section?.cancelDrag(reason);
  }
  private blur = () => this.cancelDrag("blur");
  private cancel = (event: PointerEvent) => this.cancelDrag("pointercancel", event);
  private down = (event: PointerEvent) => {
    if (this.cancelled === event.pointerId) this.cancelled = null;
  };
  // SectionHandle owns capture. Also guard a release retargeted to the canvas after capture was lost.
  private up = (event: PointerEvent) => {
    if (event.pointerId === this.cancelled) {
      this.cancelled = null;
      event.stopImmediatePropagation();
    }
  };

  private key = (event: KeyboardEvent) => {
    if (!this.section && !this.owner) return;
    if (event.isComposing || inControl(event) || this.owner?.editing?.()) return;
    if (this.section?.pointerId() != null) {
      if (event.key === "Escape") {
        consume(event);
        this.cancelDrag("escape");
      }
      return;
    }
    if (this.blocked || this.placingHole) return;
    if (event.key === "Escape" && this.owner) {
      consume(event);
      if (!event.repeat && !this.owner?.cancelChoices?.()) this.stop();
    } else if (!(event.key === "Escape" && event.repeat) && this.section?.onKeyDown(event)) consume(event);
  };
}

export function useInspectionSwitch(
  viewRef: RefObject<SceneView | null>, blocked: boolean, placingHole: boolean, sceneVersion: number,
) {
  const [tools] = useState(() => new InspectionSwitch());
  useLayoutEffect(() => tools.sceneChanged(), [tools, sceneVersion]);
  useLayoutEffect(() => tools.setBlocked(blocked, placingHole), [tools, blocked, placingHole]);
  useEffect(() => {
    if (viewRef.current) return tools.mount(viewRef.current);
  }, [tools, viewRef]);
  return tools;
}

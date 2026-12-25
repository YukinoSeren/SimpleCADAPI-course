import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import {
  SectionHandleInteraction,
  projectRayOntoAxisM,
  sectionArrowTipLocalMm,
  sectionHandleDimensionsMm,
  type HandleClickEventLike,
  type HandleGeometrySnapshot,
  type HandlePointerEventLike,
  type HandleWheelEventLike,
} from "./SectionHandle";

function makePointerEvent(
  overrides: Partial<HandlePointerEventLike> & { pointerId?: number; clientX?: number; clientY?: number },
) {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const stopImmediatePropagation = vi.fn();
  const event: HandlePointerEventLike = {
    pointerId: overrides.pointerId ?? 7,
    button: overrides.button ?? 0,
    buttons: overrides.buttons ?? 1,
    clientX: overrides.clientX ?? 200,
    clientY: overrides.clientY ?? 200,
    shiftKey: overrides.shiftKey ?? false,
    preventDefault,
    stopPropagation,
    stopImmediatePropagation,
  };
  return { event, preventDefault, stopPropagation, stopImmediatePropagation };
}

function makeClickEvent() {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const stopImmediatePropagation = vi.fn();
  const event: HandleClickEventLike = { preventDefault, stopPropagation, stopImmediatePropagation };
  return { event, preventDefault, stopPropagation, stopImmediatePropagation };
}

function makeWheelEvent(deltaY: number, shiftKey = false, clientX = 200, clientY = 180) {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const stopImmediatePropagation = vi.fn();
  const event: HandleWheelEventLike = {
    clientX,
    clientY,
    deltaY,
    shiftKey,
    preventDefault,
    stopPropagation,
    stopImmediatePropagation,
  };
  return { event, preventDefault, stopPropagation, stopImmediatePropagation };
}

function createHarness(opts?: {
  enabled?: boolean;
  initialOffsetMm?: number;
  axisSign?: 1 | -1;
  onBlurActiveInput?: (setOffset: (next: number) => void) => void;
}) {
  let enabled = opts?.enabled ?? true;
  let offsetMm = opts?.initialOffsetMm ?? 30;
  let nowMs = 1000;
  const axisSign = opts?.axisSign ?? 1;

  const setControlsEnabled = vi.fn();
  const setPointerCapture = vi.fn();
  const releasePointerCapture = vi.fn();
  const blurActiveInput = vi.fn(() => {
    opts?.onBlurActiveInput?.((next: number) => {
      offsetMm = next;
    });
  });
  const onDragStateChange = vi.fn();
  const onDragMove = vi.fn((next: number) => {
    offsetMm = next;
  });
  const onDragCommit = vi.fn();
  const onDragCancel = vi.fn();
  const onWheelStep = vi.fn();

  // Synthetic orthographic view looking along +Y at a Z-axis handle:
  // 1 CSS px upward (-Y screen) = +0.001 m (+1 mm) along world +Z.
  const originWorld = () => new THREE.Vector3(0, 0, offsetMm / 1000);
  const tipWorld = () => new THREE.Vector3(0, 0, (offsetMm + 20 * axisSign) / 1000);
  const snapshot = (): HandleGeometrySnapshot => ({
    originWorld: originWorld(),
    tipWorld: tipWorld(),
    axisWorld: new THREE.Vector3(0, 0, axisSign),
    currentOffsetMm: offsetMm,
    minMm: -9,
    maxMm: 69,
    axisSign,
  });

  const interaction = new SectionHandleInteraction({
    isEnabled: () => enabled,
    getSnapshot: snapshot,
    getCanvasRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    projectWorldToScreen: (w) => ({ x: 200 + w.x * 1000, y: 200 - (w.z - 0.03) * 1000, visible: true }),
    rayFromClient: (clientX, clientY) =>
      new THREE.Ray(
        new THREE.Vector3((clientX - 200) / 1000, -1, 0.03 + (200 - clientY) / 1000),
        new THREE.Vector3(0, 1, 0),
      ),
    setControlsEnabled,
    setPointerCapture,
    releasePointerCapture,
    blurActiveInput,
    onDragStateChange,
    onDragMove,
    onDragCommit,
    onDragCancel,
    onWheelStep,
    now: () => nowMs,
  });

  return {
    interaction,
    setEnabled: (v: boolean) => {
      enabled = v;
    },
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    getOffset: () => offsetMm,
    setControlsEnabled,
    setPointerCapture,
    releasePointerCapture,
    blurActiveInput,
    onDragStateChange,
    onDragMove,
    onDragCommit,
    onDragCancel,
    onWheelStep,
  };
}

describe("SectionHandle geometry helpers", () => {
  it("projects rays onto an axis and returns null when parallel to avoid jumps", () => {
    const base = new THREE.Vector3(0, 0, 0);
    const axis = new THREE.Vector3(0, 0, 1);
    const perpRay = new THREE.Ray(new THREE.Vector3(0, -1, 0.035), new THREE.Vector3(0, 1, 0));
    expect(projectRayOntoAxisM(perpRay, base, axis)).toBeCloseTo(0.035, 9);

    const parallelRay = new THREE.Ray(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -1));
    expect(projectRayOntoAxisM(parallelRay, base, axis)).toBeNull();
  });

  it("places arrow tip along local normal scaled from local bounds", () => {
    const bounds = { min: [-20, -20, 0] as const, max: [20, 20, 60] as const, center: [0, 0, 30] as const };
    const dims = sectionHandleDimensionsMm(bounds, [0, 0, 1]);
    expect(dims.arrowLength).toBeCloseTo(27, 6);
    const tip = sectionArrowTipLocalMm({ origin_mm: [0, 0, 30], normal: [0, 0, 1] }, bounds);
    expect(tip).toEqual([0, 0, 57]);
  });
});

describe("SectionHandleInteraction drag, Shift 1/10 sensitivity, wheel steps, and cancellation", () => {
  it("drags along the axis at 1:1 normally and 1/10 with Shift without jumping", () => {
    const h = createHarness({ initialOffsetMm: 30 });
    const down = makePointerEvent({ pointerId: 11, clientX: 200, clientY: 190 });
    expect(h.interaction.onPointerDown(down.event)).toBe(true);
    expect(h.interaction.activePointerId).toBe(11);
    expect(h.setControlsEnabled).toHaveBeenCalledWith(false);
    expect(h.onDragStateChange).toHaveBeenCalledWith(11);

    // Move 5 px up -> +5 mm (30 -> 35 mm)
    const move1 = makePointerEvent({ pointerId: 11, clientX: 200, clientY: 185, shiftKey: false });
    expect(h.interaction.onPointerMove(move1.event)).toBe(true);
    expect(h.getOffset()).toBeCloseTo(35, 6);

    // Hold Shift and move another 10 px up -> +1 mm (35 -> 36 mm, exact 1/10 sensitivity, no jump)
    const move2 = makePointerEvent({ pointerId: 11, clientX: 200, clientY: 175, shiftKey: true });
    expect(h.interaction.onPointerMove(move2.event)).toBe(true);
    expect(h.getOffset()).toBeCloseTo(36, 6);

    // Release commits 36 mm and swallows the trailing synthetic click
    const up = makePointerEvent({ pointerId: 11, clientX: 200, clientY: 175 });
    expect(h.interaction.onPointerUp(up.event)).toBe(true);
    expect(h.interaction.activePointerId).toBeNull();
    expect(h.onDragCommit).toHaveBeenCalledTimes(1);
    expect(h.onDragCommit.mock.calls[0][0]).toBeCloseTo(36, 6);
    expect(h.setControlsEnabled).toHaveBeenLastCalledWith(true);

    const click = makeClickEvent();
    expect(h.interaction.onClick(click.event)).toBe(true);
    expect(click.stopImmediatePropagation).toHaveBeenCalled();
  });

  it("steps 1 mm normally and 0.1 mm with Shift on wheel over handle, and ignores wheel when hidden", () => {
    const h = createHarness();
    const wUp = makeWheelEvent(-100, false, 200, 190);
    expect(h.interaction.onWheel(wUp.event)).toBe(true);
    expect(wUp.preventDefault).toHaveBeenCalled();
    expect(h.onWheelStep).toHaveBeenLastCalledWith(1);

    const wDownShift = makeWheelEvent(100, true, 200, 190);
    expect(h.interaction.onWheel(wDownShift.event)).toBe(true);
    expect(h.onWheelStep).toHaveBeenLastCalledWith(-0.1);

    h.setEnabled(false);
    const wHidden = makeWheelEvent(-100, false, 200, 190);
    expect(h.interaction.onWheel(wHidden.event)).toBe(false);
    expect(h.onWheelStep).toHaveBeenCalledTimes(2);
  });

  it.each(["esc", "blur", "pointercancel"] as const)(
    "swallows trailing pointerup and synthetic click with < 4 CSS px movement after %s cancellation",
    (mode) => {
      const h = createHarness({ initialOffsetMm: 30 });
      const down = makePointerEvent({ pointerId: 21, clientX: 200, clientY: 190 });
      expect(h.interaction.onPointerDown(down.event)).toBe(true);

      // Tiny 2 CSS px drag (< 4 CSS px click-selection threshold)
      const move = makePointerEvent({ pointerId: 21, clientX: 200, clientY: 188 });
      expect(h.interaction.onPointerMove(move.event)).toBe(true);
      expect(h.getOffset()).toBeCloseTo(32, 6);

      if (mode === "pointercancel") {
        const cancelEvt = makePointerEvent({ pointerId: 21, clientX: 200, clientY: 188 });
        expect(h.interaction.onPointerCancel(cancelEvt.event)).toBe(true);
        expect(cancelEvt.stopImmediatePropagation).toHaveBeenCalled();
      } else {
        // Both Esc and window blur invoke the same unified cancelDrag() entry point.
        expect(h.interaction.cancelDrag()).toBe(true);
      }

      expect(h.interaction.activePointerId).toBeNull();
      expect(h.onDragCancel).toHaveBeenCalledTimes(1);
      expect(h.onDragCommit).not.toHaveBeenCalled();
      expect(h.setControlsEnabled).toHaveBeenLastCalledWith(true);

      // Trailing pointerup for the cancelled pointer must be swallowed and must NOT commit.
      const trailingUp = makePointerEvent({ pointerId: 21, clientX: 200, clientY: 188 });
      expect(h.interaction.onPointerUp(trailingUp.event)).toBe(true);
      expect(trailingUp.stopImmediatePropagation).toHaveBeenCalled();
      expect(h.onDragCommit).not.toHaveBeenCalled();

      // Synthetic click right after pointerup must also be swallowed so normal selection never fires.
      const syntheticClick = makeClickEvent();
      expect(h.interaction.onClick(syntheticClick.event)).toBe(true);
      expect(syntheticClick.stopImmediatePropagation).toHaveBeenCalled();

      // Later unrelated click after suppression window passes normally.
      h.advanceMs(500);
      const laterClick = makeClickEvent();
      expect(h.interaction.onClick(laterClick.event)).toBe(false);
    },
  );

  it("clears cancelled pointer tracking when pointerup occurs outside canvas or is intercepted, and blurs focused inputs on handle press", () => {
    const h = createHarness({ initialOffsetMm: 30 });
    const down = makePointerEvent({ pointerId: 1, clientX: 200, clientY: 190, buttons: 1 });
    expect(h.interaction.onPointerDown(down.event)).toBe(true);
    expect(h.blurActiveInput).toHaveBeenCalledTimes(1);

    expect(h.interaction.cancelDrag()).toBe(true);
    expect(h.onDragCancel).toHaveBeenCalledTimes(1);

    // Case A: pointerup happened outside canvas (never reached domElement) -> hover move with buttons === 0 clears stale pointerId.
    const hoverMove = makePointerEvent({ pointerId: 1, clientX: 50, clientY: 50, buttons: 0 });
    expect(h.interaction.onPointerMove(hoverMove.event)).toBe(false);
    expect(hoverMove.stopImmediatePropagation).not.toHaveBeenCalled();

    // Immediate next click/orbit on the canvas (outside handle) must NOT be swallowed even within 400 ms.
    const orbitDown = makePointerEvent({ pointerId: 1, button: 2, buttons: 2, clientX: 50, clientY: 50 });
    expect(h.interaction.onPointerDown(orbitDown.event)).toBe(false);
    const orbitMove = makePointerEvent({ pointerId: 1, button: 2, buttons: 2, clientX: 80, clientY: 60 });
    expect(h.interaction.onPointerMove(orbitMove.event)).toBe(false);
    const orbitUp = makePointerEvent({ pointerId: 1, button: 2, buttons: 0, clientX: 80, clientY: 60 });
    expect(h.interaction.onPointerUp(orbitUp.event)).toBe(false);
    const canvasClick = makeClickEvent();
    expect(h.interaction.onClick(canvasClick.event)).toBe(false);

    // Case B: pointerup intercepted by M-04 -> next press with same pointerId outside handle clears stale id immediately.
    const down2 = makePointerEvent({ pointerId: 1, clientX: 200, clientY: 190, buttons: 1 });
    expect(h.interaction.onPointerDown(down2.event)).toBe(true);
    expect(h.interaction.cancelDrag()).toBe(true);
    // No pointermove(buttons:0) and no pointerup reached the handle; user directly clicks a block at (50, 50).
    const blockDown = makePointerEvent({ pointerId: 1, button: 0, buttons: 1, clientX: 50, clientY: 50 });
    expect(h.interaction.onPointerDown(blockDown.event)).toBe(false);
    const blockUp = makePointerEvent({ pointerId: 1, button: 0, buttons: 0, clientX: 50, clientY: 50 });
    expect(h.interaction.onPointerUp(blockUp.event)).toBe(false);
    const blockClick = makeClickEvent();
    expect(h.interaction.onClick(blockClick.event)).toBe(false);
  });

  it("refreshes the starting offset after blurring a dirty numeric input on handle press", () => {
    // Plane starts at 30 mm; user typed 50 in numeric input (no Enter), then grabs the 3D handle.
    const h = createHarness({
      initialOffsetMm: 30,
      onBlurActiveInput: (setOffset) => setOffset(50),
    });

    const down = makePointerEvent({ pointerId: 31, clientX: 200, clientY: 190 });
    expect(h.interaction.onPointerDown(down.event)).toBe(true);
    expect(h.blurActiveInput).toHaveBeenCalledTimes(1);

    // Drag 10 px upward (+10 mm) -> must advance from the blurred-and-committed 50 mm to 60 mm, not 40 mm.
    const move = makePointerEvent({ pointerId: 31, clientX: 200, clientY: 180 });
    expect(h.interaction.onPointerMove(move.event)).toBe(true);
    expect(h.getOffset()).toBeCloseTo(60, 6);

    const up = makePointerEvent({ pointerId: 31, clientX: 200, clientY: 180, buttons: 0 });
    expect(h.interaction.onPointerUp(up.event)).toBe(true);
    expect(h.onDragCommit).toHaveBeenCalledTimes(1);
    expect(h.onDragCommit.mock.calls[0][0]).toBeCloseTo(60, 6);
  });
});

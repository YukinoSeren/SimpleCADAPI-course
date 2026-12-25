import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import type { SectionContourState } from "@/lib/section";
import { CAD_TO_GLTF } from "@/scene/cad-three";
import { inspectionPose } from "@/scene/explode-pose";

import {
  SectionSliderInteraction,
  axisSliderRangeMm,
  computeLookAtSectionPose,
  computeNodeLocalBoundsMm,
  formatSectionOffsetMm,
  handleExternalSectionClipCleared,
  handleSectionKeyDown,
  isEditableKeyboardTarget,
  parseSectionOffsetInput,
  planeForAxisOffset,
  summarizeSectionContours,
  type SectionKeyEventLike,
  type SliderPointerEventLike,
} from "./SectionPanel";

function makeKeyEvent(
  key: string,
  opts?: Partial<Omit<SectionKeyEventLike, "key" | "preventDefault" | "stopImmediatePropagation">>,
) {
  const preventDefault = vi.fn();
  const stopImmediatePropagation = vi.fn();
  const event: SectionKeyEventLike = {
    key,
    defaultPrevented: opts?.defaultPrevented ?? false,
    ctrlKey: opts?.ctrlKey ?? false,
    metaKey: opts?.metaKey ?? false,
    altKey: opts?.altKey ?? false,
    target: opts?.target ?? null,
    preventDefault,
    stopImmediatePropagation,
  };
  return { event, preventDefault, stopImmediatePropagation };
}

function makeTargetWithClosest(matchedSelectors: string[]): EventTarget {
  return {
    closest: (selector: string) =>
      matchedSelectors.some((token) => selector.includes(token)) ? ({} as Element) : null,
  } as unknown as EventTarget;
}

describe("SectionPanel bounds, slider range, and look-at pose", () => {
  it("computes part-local CAD bounds for a 60 mm tube -> Z range [-9, +69] mm centered at 30 mm", () => {
    const node = new THREE.Group();
    node.userData.nodeId = "node/tube";

    // Build CAD points for tube OD 40, H 60 mm in [x: -20..20, y: -20..20, z: 0..60] converted to glTF metres.
    const cadCorners: [number, number, number][] = [
      [-20, -20, 0],
      [20, -20, 0],
      [20, 20, 60],
      [-20, 20, 60],
    ];
    const verts: number[] = [];
    for (const c of cadCorners) {
      const p = new THREE.Vector3(...c).applyMatrix4(CAD_TO_GLTF);
      verts.push(p.x, p.y, p.z);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
    mesh.name = "cad-faces";
    mesh.userData.nodeId = "node/tube";
    node.add(mesh);

    // An overlay or sibling node child must not pollute the target part's local bounds.
    const overlayGeo = new THREE.BufferGeometry();
    overlayGeo.setAttribute("position", new THREE.Float32BufferAttribute([10, 10, 10], 3));
    const overlay = new THREE.Mesh(overlayGeo, new THREE.MeshBasicMaterial());
    overlay.name = "entity-overlay";
    node.add(overlay);

    const bounds = computeNodeLocalBoundsMm(node, "node/tube");
    expect(bounds).toEqual({
      min: [-20, -20, 0],
      max: [20, 20, 60],
      center: [0, 0, 30],
    });

    const zRange = axisSliderRangeMm(bounds!, "z");
    expect(zRange).toEqual({ min: -9, max: 69, center: 30 });

    const planePos = planeForAxisOffset(bounds!, "z", 30, false);
    expect(planePos).toEqual({ origin_mm: [0, 0, 30], normal: [0, 0, 1] });
    const planeNeg = planeForAxisOffset(bounds!, "z", 30, true);
    expect(planeNeg).toEqual({ origin_mm: [0, 0, 30], normal: [0, 0, -1] });
  });

  it("aims the look-at camera from the clipped (-normal) side toward the cut face even under explode offset", () => {
    const bounds = { min: [-20, -20, 0] as const, max: [20, 20, 60] as const, center: [0, 0, 30] as const };
    const pose = inspectionPose(new THREE.Matrix4(), [0, -45, 0], new THREE.Matrix4());
    const camera = new THREE.PerspectiveCamera(36, 1.5, 0.001, 100);
    const viewStub = {
      inspectionPose: () => ({ nodeId: "node/tube", pose, poseRevision: 1 }),
      engine: { camera },
    } as unknown as Parameters<typeof computeLookAtSectionPose>[0];

    const plane = planeForAxisOffset(bounds, "z", 30, false);
    const camPose = computeLookAtSectionPose(viewStub, "node/tube", plane, bounds);
    expect(camPose).not.toBeNull();
    // Target is (0, -45, 30) mm in glTF metres -> (0, 0.03, 0.045)
    expect(camPose!.target.x).toBeCloseTo(0, 6);
    expect(camPose!.target.y).toBeCloseTo(0.03, 6);
    expect(camPose!.target.z).toBeCloseTo(0.045, 6);
    // Retained normal is CAD +Z = glTF +Y, so camera stands on clipped side (glTF -Y -> y < target.y)
    expect(camPose!.position.y).toBeLessThan(camPose!.target.y);
    const viewDir = camPose!.target.clone().sub(camPose!.position).normalize();
    expect(Math.abs(viewDir.dot(camPose!.up))).toBeLessThan(1e-6);
    expect(camPose!.up.length()).toBeCloseTo(1, 6);
  });
});

describe("summarizeSectionContours status classification and area gating", () => {
  const baseState: SectionContourState = {
    active: true,
    source: "formal",
    phase: "ready",
    binding: null,
    target: { nodeId: "node/tube", occurrence_key: "occ/tube" },
    section_session_id: "s-1",
    plane: { origin_mm: [0, 0, 30], normal: [0, 0, 1] },
    plane_revision: 1,
    request_id: 1,
    reused_from_plane_revision: null,
    section_status: "ready",
    contours: [
      { index: 0, closed: true, role: "material", area: 1256.637, samples_3d: [[20, 0, 30], [0, 20, 30]] },
      { index: 1, closed: true, role: "hole", area: 452.389, samples_3d: [[12, 0, 30], [0, 12, 30]] },
    ],
    area_valid: true,
    material_area: 804.248,
    raw_edge_count: 2,
    raw_vertex_count: 2,
    error_code: null,
    message: null,
  };

  it("shows loop counts and area only when area_valid is true", () => {
    const ready = summarizeSectionContours(baseState);
    expect(ready).toMatchObject({
      kind: "ready",
      closedCount: 2,
      outerCount: 1,
      holeCount: 1,
      openCount: 0,
      areaValid: true,
      materialAreaMm2: 804.248,
    });

    const openInvalid = summarizeSectionContours({
      ...baseState,
      contours: [
        ...baseState.contours,
        { index: 2, closed: false, area: null, samples_3d: [[0, 0, 30], [1, 0, 30]] },
      ],
      area_valid: false,
      material_area: 804.248,
    });
    expect(openInvalid.areaValid).toBe(false);
    expect(openInvalid.materialAreaMm2).toBeNull();
    expect(openInvalid.openCount).toBe(1);
  });

  it("distinguishes true empty, contact_only, filtered_empty, and query errors without leaking area", () => {
    expect(summarizeSectionContours({ ...baseState, phase: "empty", section_status: "empty", contours: [], area_valid: false, material_area: null }).kind).toBe("empty_true");
    expect(summarizeSectionContours({ ...baseState, phase: "contact_only", section_status: "contact_only", contours: [], area_valid: false, material_area: null }).kind).toBe("empty_touch");
    expect(summarizeSectionContours({ ...baseState, phase: "filtered_empty", section_status: "filtered_empty", contours: [], area_valid: false, material_area: null }).kind).toBe("empty_filtered");

    const failed = summarizeSectionContours({
      ...baseState,
      phase: "budget_exceeded",
      section_status: "budget_exceeded",
      error_code: "budget_exceeded",
      message: "exceeded sampling budget",
    });
    expect(failed.kind).toBe("error");
    expect(failed.materialAreaMm2).toBeNull();
    expect(failed.closedCount).toBe(0);
    expect(failed.errorCode).toBe("budget_exceeded");

    const solveFailed = summarizeSectionContours({
      ...baseState,
      phase: "solve_failed",
      section_status: "solve_failed",
      error_code: "solve_failed",
      message: "kernel solve failed",
    });
    expect(solveFailed.kind).toBe("error");
    expect(solveFailed.materialAreaMm2).toBeNull();
  });
});

describe("SectionPanel keyboard shortcuts and M-04 shared Esc dispatch contract", () => {
  it("handles X/Y/Z and F when active, ignores Ctrl/Meta/Alt combos, and yields to editable inputs/dialogs", () => {
    const selectAxis = vi.fn();
    const toggleFlip = vi.fn();
    const cancelDrag = vi.fn(() => true);
    const closeSectionFromEsc = vi.fn(() => true);
    const ctx = {
      active: true,
      otherClickToolActive: false,
      isDragging: () => false,
      cancelDrag,
      closeSectionFromEsc,
      selectAxis,
      toggleFlip,
    };

    expect(handleSectionKeyDown(makeKeyEvent("x").event, ctx)).toBe(true);
    expect(handleSectionKeyDown(makeKeyEvent("Y").event, ctx)).toBe(true);
    expect(handleSectionKeyDown(makeKeyEvent("z").event, ctx)).toBe(true);
    expect(handleSectionKeyDown(makeKeyEvent("f").event, ctx)).toBe(true);
    expect(selectAxis.mock.calls).toEqual([["x"], ["y"], ["z"]]);
    expect(toggleFlip).toHaveBeenCalledTimes(1);

    // Modifier combos (e.g. Ctrl+Z undo) must never trigger section axis switching.
    expect(handleSectionKeyDown(makeKeyEvent("z", { ctrlKey: true }).event, ctx)).toBe(false);
    expect(handleSectionKeyDown(makeKeyEvent("z", { metaKey: true }).event, ctx)).toBe(false);
    expect(handleSectionKeyDown(makeKeyEvent("f", { altKey: true }).event, ctx)).toBe(false);
    expect(selectAxis).toHaveBeenCalledTimes(3);
    expect(toggleFlip).toHaveBeenCalledTimes(1);

    // Editable inputs / code editor / dialogs consume keys first.
    const inputTarget = makeTargetWithClosest(["textarea"]);
    expect(isEditableKeyboardTarget(inputTarget)).toBe(true);
    expect(handleSectionKeyDown(makeKeyEvent("x", { target: inputTarget }).event, ctx)).toBe(false);
    expect(handleSectionKeyDown(makeKeyEvent("Escape", { target: inputTarget }).event, ctx)).toBe(false);
    expect(closeSectionFromEsc).not.toHaveBeenCalled();
  });

  it("coordinates with M-04 unified Esc dispatch: drag cancel > measurement exit > idle section close", () => {
    let draggingPointerId: number | null = 9;
    let measurementActive = true;
    let sectionActive = true;
    const cancelSectionDrag = vi.fn(() => {
      if (draggingPointerId === null) return false;
      draggingPointerId = null;
      return true;
    });
    const exitMeasurement = vi.fn(() => {
      measurementActive = false;
    });
    const closeSection = vi.fn(() => {
      sectionActive = false;
      return true;
    });

    // Simulate M-04 unified Esc dispatcher calling registered section hooks.
    const dispatchSharedEsc = (event: SectionKeyEventLike) => {
      if (isEditableKeyboardTarget(event.target)) return;
      if (draggingPointerId !== null && cancelSectionDrag()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (measurementActive) {
        event.preventDefault();
        event.stopImmediatePropagation();
        exitMeasurement();
        return;
      }
      handleSectionKeyDown(event, {
        active: sectionActive,
        otherClickToolActive: measurementActive,
        isDragging: () => draggingPointerId !== null,
        cancelDrag: cancelSectionDrag,
        closeSectionFromEsc: closeSection,
        selectAxis: vi.fn(),
        toggleFlip: vi.fn(),
      });
    };

    // 1. Esc while dragging section handle with measurement active -> cancels drag only, keeps measurement & section.
    dispatchSharedEsc(makeKeyEvent("Escape").event);
    expect(cancelSectionDrag).toHaveBeenCalledTimes(1);
    expect(draggingPointerId).toBeNull();
    expect(measurementActive).toBe(true);
    expect(sectionActive).toBe(true);

    // 2. Esc while idle with measurement active -> exits measurement only, keeps section.
    dispatchSharedEsc(makeKeyEvent("Escape").event);
    expect(exitMeasurement).toHaveBeenCalledTimes(1);
    expect(measurementActive).toBe(false);
    expect(sectionActive).toBe(true);

    // 3. Esc while section is idle and no click tool is active -> closes section.
    dispatchSharedEsc(makeKeyEvent("Escape").event);
    expect(closeSection).toHaveBeenCalledTimes(1);
    expect(sectionActive).toBe(false);
  });
});

describe("SectionSliderInteraction (Shift 1/10 sensitivity and post-Esc lockout) and numeric input parsing", () => {
  function sliderEvt(overrides: Partial<SliderPointerEventLike>): SliderPointerEventLike {
    return {
      pointerId: overrides.pointerId ?? 5,
      button: overrides.button ?? 0,
      buttons: overrides.buttons ?? 1,
      clientX: overrides.clientX ?? 100,
      shiftKey: overrides.shiftKey ?? false,
      preventDefault: vi.fn(),
    };
  }

  it("scales slider pointer movement to exact 1/10 when Shift is held without jumping", () => {
    let value = 30;
    const onPreview = vi.fn((v: number) => { value = v; });
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const slider = new SectionSliderInteraction({
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      focusSlider: vi.fn(),
      onDragStart: vi.fn(),
      onPreview,
      onDragEnd: vi.fn(),
      onCommit,
      onCancel,
    });

    // Track width = 274 - 14 = 260 px, range = -9..69 (span 78 mm) -> 0.3 mm/px.
    // Thumb at 30 mm sits at x = 7 + ((30 - (-9)) / 78) * 260 = 137 px.
    const rect = { left: 0, width: 274 };
    const range = { min: -9, max: 69 };

    // Normal drag 40 px right -> +12.0 mm (30 -> 42 mm).
    expect(slider.onPointerDown(sliderEvt({ clientX: 137 }), rect, range, value)).toBe(true);
    expect(slider.onPointerMove(sliderEvt({ clientX: 177, shiftKey: false }))).toBe(true);
    expect(value).toBeCloseTo(42, 6);

    // Hold Shift and drag another 40 px right -> +1.2 mm (42 -> 43.2 mm, exact 1/10 sensitivity, no jump).
    expect(slider.onPointerMove(sliderEvt({ clientX: 217, shiftKey: true }))).toBe(true);
    expect(value).toBeCloseTo(43.2, 6);

    expect(slider.onPointerUp(sliderEvt({ clientX: 217, buttons: 0 }))).toBe(true);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit.mock.calls[0][0]).toBeCloseTo(43.2, 6);
  });

  it("ignores continued pointer movement after Esc cancellation until pointerup", () => {
    let value = 30;
    const onPreview = vi.fn((v: number) => { value = v; });
    const onCommit = vi.fn();
    const onCancel = vi.fn(() => { value = 30; });
    const slider = new SectionSliderInteraction({
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      onDragStart: vi.fn(),
      onPreview,
      onDragEnd: vi.fn(),
      onCommit,
      onCancel,
    });
    const rect = { left: 0, width: 274 };
    const range = { min: -9, max: 69 };

    // Drag 30 -> 36.3 mm, press Esc -> reverts to 30 mm.
    expect(slider.onPointerDown(sliderEvt({ pointerId: 3, clientX: 137 }), rect, range, value)).toBe(true);
    expect(slider.onPointerMove(sliderEvt({ pointerId: 3, clientX: 158 }))).toBe(true);
    expect(value).toBeCloseTo(36.3, 4);
    expect(slider.cancelDrag()).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(value).toBe(30);
    expect(slider.isPointerControlled()).toBe(true);

    // Continuing to drag while button is still held must NOT move the plane or commit.
    onPreview.mockClear();
    expect(slider.onPointerMove(sliderEvt({ pointerId: 3, clientX: 185, buttons: 1 }))).toBe(true);
    expect(slider.onPointerMove(sliderEvt({ pointerId: 3, clientX: 210, buttons: 1 }))).toBe(true);
    expect(onPreview).not.toHaveBeenCalled();
    expect(value).toBe(30);

    // Releasing the cancelled press clears lockout without committing.
    expect(slider.onPointerUp(sliderEvt({ pointerId: 3, clientX: 210, buttons: 0 }))).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
    expect(slider.isPointerControlled()).toBe(false);
  });

  it("drops saved snapshot before cancelling slider drag on external clip clear so removed clips are never re-applied", () => {
    let value = 30;
    let active = true;
    let draggingPointerId: number | null = null;
    let lastCommitted: { nodeId: string; offsetMm: number } | null = {
      nodeId: "node/tube_and_block/tube_inst",
      offsetMm: 30,
    };
    let appliedClip: { nodeId: string; offsetMm: number } | null = {
      nodeId: "node/tube_and_block/tube_inst",
      offsetMm: 30,
    };
    let nodePresent = true;

    const setSectionClip = vi.fn((next: { nodeId: string; offsetMm: number }) => {
      if (!nodePresent) {
        throw new Error(`no node ${next.nodeId} on screen`);
      }
      appliedClip = next;
    });

    const restoreLastCommitted = vi.fn(() => {
      if (!lastCommitted) return;
      value = lastCommitted.offsetMm;
      setSectionClip(lastCommitted);
    });

    const onPreview = vi.fn((v: number) => {
      value = v;
    });
    const onCommit = vi.fn();
    const slider = new SectionSliderInteraction({
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      onDragStart: (pid) => {
        draggingPointerId = pid;
      },
      onPreview,
      onDragEnd: () => {
        draggingPointerId = null;
      },
      onCommit,
      onCancel: restoreLastCommitted,
    });

    const rect = { left: 0, width: 274 };
    const range = { min: -9, max: 69 };

    // Case A: User holds slider while target instance is renamed / removed on reload.
    expect(slider.onPointerDown(sliderEvt({ pointerId: 4, clientX: 137 }), rect, range, value)).toBe(true);
    expect(slider.onPointerMove(sliderEvt({ pointerId: 4, clientX: 167 }))).toBe(true);
    expect(draggingPointerId).toBe(4);

    nodePresent = false;
    appliedClip = null;
    setSectionClip.mockClear();
    onPreview.mockClear();

    expect(() =>
      handleExternalSectionClipCleared({
        dropSnapshot: () => {
          active = false;
          lastCommitted = null;
        },
        cancelHandle: () => {},
        cancelSlider: () => {
          slider.cancelDrag();
        },
        clearDragging: () => {
          draggingPointerId = null;
        },
        deactivateUi: () => {
          active = false;
        },
      }),
    ).not.toThrow();

    expect(active).toBe(false);
    expect(draggingPointerId).toBeNull();
    expect(appliedClip).toBeNull();
    expect(setSectionClip).not.toHaveBeenCalled();

    // Trailing movement & release of the held pointer must emit 0 previews and 0 commits.
    expect(slider.onPointerMove(sliderEvt({ pointerId: 4, clientX: 197, buttons: 1 }))).toBe(true);
    expect(slider.onPointerUp(sliderEvt({ pointerId: 4, clientX: 197, buttons: 0 }))).toBe(true);
    expect(onPreview).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();

    // Case B: Node still exists when clip is cleared externally during slider drag -> clip must stay null.
    nodePresent = true;
    active = true;
    value = 30;
    lastCommitted = { nodeId: "node/tube_and_block/tube_inst", offsetMm: 30 };
    appliedClip = { nodeId: "node/tube_and_block/tube_inst", offsetMm: 30 };
    slider.resetCancelledPointer();

    expect(slider.onPointerDown(sliderEvt({ pointerId: 5, clientX: 137 }), rect, range, value)).toBe(true);
    expect(slider.onPointerMove(sliderEvt({ pointerId: 5, clientX: 157 }))).toBe(true);

    appliedClip = null;
    setSectionClip.mockClear();
    handleExternalSectionClipCleared({
      dropSnapshot: () => {
        active = false;
        lastCommitted = null;
      },
      cancelHandle: () => {},
      cancelSlider: () => {
        slider.cancelDrag();
      },
      clearDragging: () => {
        draggingPointerId = null;
      },
      deactivateUi: () => {
        active = false;
      },
    });
    expect(active).toBe(false);
    expect(appliedClip).toBeNull();
    expect(setSectionClip).not.toHaveBeenCalled();

    // Reopening resets cancelled-pointer lockout so keyboard range edits work immediately.
    slider.resetCancelledPointer();
    expect(slider.isPointerControlled()).toBe(false);
  });

  it("keeps the slider pinned at track ends while the pointer overshoots outside the track", () => {
    let value = 30;
    const onPreview = vi.fn((v: number) => {
      value = v;
    });
    const slider = new SectionSliderInteraction({
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      onDragStart: vi.fn(),
      onPreview,
      onDragEnd: vi.fn(),
      onCommit: vi.fn(),
      onCancel: vi.fn(),
    });

    // Track spans [7, 267] (width 260 px) for [-9, 69] mm -> 0.3 mm/px; thumb at 30 mm is at x = 137.
    const rect = { left: 0, width: 274 };
    const range = { min: -9, max: 69 };

    expect(slider.onPointerDown(sliderEvt({ pointerId: 8, clientX: 137 }), rect, range, value)).toBe(true);
    // Overshoot 60 px past right end (267 + 60 = 327) -> pinned at 69 mm.
    expect(slider.onPointerMove(sliderEvt({ pointerId: 8, clientX: 327 }))).toBe(true);
    expect(value).toBe(69);

    // Move back 30 px (still 30 px outside right end at 297) -> stays pinned at 69 mm with 0 previews.
    onPreview.mockClear();
    expect(slider.onPointerMove(sliderEvt({ pointerId: 8, clientX: 297 }))).toBe(true);
    expect(value).toBe(69);
    expect(onPreview).not.toHaveBeenCalled();

    // Re-enter track by 10 px (267 - 10 = 257) -> resumes 1:1 at 66.0 mm.
    expect(slider.onPointerMove(sliderEvt({ pointerId: 8, clientX: 257 }))).toBe(true);
    expect(value).toBeCloseTo(66, 6);

    // Symmetric overshoot 60 px past left end (7 - 60 = -53) -> pinned at -9 mm; back 30 px (-23) stays -9 mm.
    expect(slider.onPointerMove(sliderEvt({ pointerId: 8, clientX: -53 }))).toBe(true);
    expect(value).toBe(-9);
    onPreview.mockClear();
    expect(slider.onPointerMove(sliderEvt({ pointerId: 8, clientX: -23 }))).toBe(true);
    expect(value).toBe(-9);
    expect(onPreview).not.toHaveBeenCalled();

    // Re-enter left end by 10 px (7 + 10 = 17) -> resumes 1:1 at -6.0 mm.
    expect(slider.onPointerMove(sliderEvt({ pointerId: 8, clientX: 17 }))).toBe(true);
    expect(value).toBeCloseTo(-6, 6);
    expect(slider.onPointerUp(sliderEvt({ pointerId: 8, clientX: 17, buttons: 0 }))).toBe(true);

    // Shift fine drag starting mid-track past trackRight (without hitting maxMm) still tracks smoothly.
    value = 30;
    expect(slider.onPointerDown(sliderEvt({ pointerId: 9, clientX: 137, shiftKey: true }), rect, range, value)).toBe(true);
    expect(slider.onPointerMove(sliderEvt({ pointerId: 9, clientX: 327, shiftKey: true }))).toBe(true);
    expect(value).toBeCloseTo(35.7, 4);
    expect(slider.onPointerMove(sliderEvt({ pointerId: 9, clientX: 297, shiftKey: true }))).toBe(true);
    expect(value).toBeCloseTo(34.8, 4);
    expect(slider.onPointerUp(sliderEvt({ pointerId: 9, clientX: 297, buttons: 0 }))).toBe(true);
  });

  it("refreshes the slider starting offset after focusSlider blurs and commits a dirty numeric input", () => {
    let liveValue = 30;
    const onPreview = vi.fn((v: number) => {
      liveValue = v;
    });
    const onCommit = vi.fn();
    const slider = new SectionSliderInteraction({
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      // Simulates numeric input onBlur synchronously committing 50 mm when slider receives focus.
      focusSlider: () => {
        liveValue = 50;
      },
      getCurrentOffsetMm: () => liveValue,
      onDragStart: vi.fn(),
      onPreview,
      onDragEnd: vi.fn(),
      onCommit,
      onCancel: vi.fn(),
    });

    const rect = { left: 0, width: 274 };
    const range = { min: -9, max: 69 };

    // Passed stale render closure value (30), holding Shift and dragging +40 px (+1.2 mm) must advance from 50 -> 51.2.
    expect(slider.onPointerDown(sliderEvt({ pointerId: 10, clientX: 137, shiftKey: true }), rect, range, 30)).toBe(true);
    expect(onPreview).not.toHaveBeenCalled();
    expect(slider.onPointerMove(sliderEvt({ pointerId: 10, clientX: 177, shiftKey: true }))).toBe(true);
    expect(liveValue).toBeCloseTo(51.2, 6);
    expect(slider.onPointerUp(sliderEvt({ pointerId: 10, clientX: 177, buttons: 0 }))).toBe(true);
    expect(onCommit).toHaveBeenCalledWith(51.2);
  });

  it("never submits empty or unedited numeric input and preserves 3-decimal precision", () => {
    expect(formatSectionOffsetMm(30)).toBe("30.00");
    expect(formatSectionOffsetMm(22.125)).toBe("22.125");
    expect(parseSectionOffsetInput("", true)).toBeNull();
    expect(parseSectionOffsetInput("   ", true)).toBeNull();
    expect(parseSectionOffsetInput("22.125", false)).toBeNull();
    expect(parseSectionOffsetInput("30.00", false)).toBeNull();
    expect(parseSectionOffsetInput("22.125", true)).toBe(22.125);
    expect(parseSectionOffsetInput("-5", true)).toBe(-5);
  });
});

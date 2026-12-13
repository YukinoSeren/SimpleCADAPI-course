import { describe, expect, it, vi } from "vitest";

import type { PickResult } from "@/scene/scene-view";
import { dispatchInspectionPick } from "./useInspectionTools";

const pick: PickResult = { nodeId: "part", entityId: "face-1", mode: "face", entity: null, additive: true };
const idle = { placing: false, drawing: false, placingHole: false, choosingSketchFace: false, sketching: false };

describe("viewport pick dispatch", () => {
  it.each(["placing", "drawing", "placingHole"] as const)("consumes a pick while %s, even when choosing a sketch face", (guard) => {
    const pickSketchFace = vi.fn(async () => {});
    const pickGeometry = vi.fn();

    dispatchInspectionPick({ ...idle, [guard]: true, choosingSketchFace: true, sketching: true }, pick, pickSketchFace, pickGeometry);

    expect(pickSketchFace).not.toHaveBeenCalled();
    expect(pickGeometry).not.toHaveBeenCalled();
  });

  it("starts sketch face selection immediately without awaiting it or selecting geometry", () => {
    const pickSketchFace = vi.fn(async () => {});
    const pickGeometry = vi.fn();

    const result = dispatchInspectionPick({ ...idle, choosingSketchFace: true, sketching: true }, pick, pickSketchFace, pickGeometry);

    expect(result).toBeUndefined();
    expect(pickSketchFace).toHaveBeenCalledExactlyOnceWith(pick);
    expect(pickGeometry).not.toHaveBeenCalled();
  });

  it("consumes a pick once the sketch plane has been chosen", () => {
    const pickSketchFace = vi.fn(async () => {});
    const pickGeometry = vi.fn();

    dispatchInspectionPick({ ...idle, sketching: true }, pick, pickSketchFace, pickGeometry);

    expect(pickSketchFace).not.toHaveBeenCalled();
    expect(pickGeometry).not.toHaveBeenCalled();
  });

  it("passes the unmodified pick through to geometry selection when idle", () => {
    const pickSketchFace = vi.fn(async () => {});
    const pickGeometry = vi.fn();

    dispatchInspectionPick(idle, pick, pickSketchFace, pickGeometry);

    expect(pickSketchFace).not.toHaveBeenCalled();
    expect(pickGeometry).toHaveBeenCalledExactlyOnceWith(pick);
    expect(pickGeometry.mock.calls[0][0]).toBe(pick);
  });
});

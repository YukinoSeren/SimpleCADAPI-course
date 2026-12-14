import { describe, expect, it, vi } from "vitest";

import { handleMeasurementEscape } from "./useMeasurementSelection";

function keyEvent(key: string, focusedSelector?: string, defaultPrevented = false) {
  const target = Object.assign(new EventTarget(), {
    closest: (query: string) => query.split(",").map((selector) => selector.trim()).includes(focusedSelector ?? "")
      ? target : null,
  });
  return { key, target, defaultPrevented, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
}

describe("measurement Escape", () => {
  it.each(["input", "textarea", "select", "[contenteditable]:not([contenteditable=false])", ".cm-editor", "[role=dialog]"])(
    "leaves Escape to the focused %s control",
    (selector) => {
      const event = keyEvent("Escape", selector);
      const dismiss = vi.fn();
      handleMeasurementEscape(event, dismiss);
      expect(dismiss).not.toHaveBeenCalled();
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopImmediatePropagation).not.toHaveBeenCalled();
    },
  );

  it("dismisses measurement once when Escape reaches the viewport", () => {
    const event = keyEvent("Escape");
    const dismiss = vi.fn();
    handleMeasurementEscape(event, dismiss);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("leaves other keys and already handled Escape alone", () => {
    const dismiss = vi.fn();
    handleMeasurementEscape(keyEvent("Enter"), dismiss);
    handleMeasurementEscape(keyEvent("Escape", undefined, true), dismiss);
    expect(dismiss).not.toHaveBeenCalled();
  });
});

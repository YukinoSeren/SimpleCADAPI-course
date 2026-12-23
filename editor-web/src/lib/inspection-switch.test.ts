import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { SceneView } from "@/scene/scene-view";
import { bindClickSelection } from "@/scene/components/click-selection";
import { InspectionSwitch } from "./inspection-switch";
import { activateMeasurement } from "./measure-selection";
import type { InspectionHit } from "./inspection-contracts";

function setup() {
  const host = new EventTarget() as Window;
  const canvas = new EventTarget() as HTMLElement;
  const ordinary = vi.fn();
  const measure = vi.fn();
  const annotation = vi.fn();
  const view = Object.assign(Object.create(SceneView.prototype) as SceneView, {
    engine: { domElement: canvas, setVertexCloudsVisible: vi.fn(), nodes: [{}] },
    onPick: ordinary, onClear: vi.fn(), pick: vi.fn(() => ({ nodeId: "part" })),
    pickInspectionHit: vi.fn(() => ({ occurrenceKey: "part" } as InspectionHit)),
  });
  const tools = new InspectionSwitch();
  const unmount = tools.mount(view, host);
  const click = () => view["dispatchViewportClick"]({ metaKey: true } as PointerEvent);
  const key = (code = "Escape") => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: code });
    host.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const start = (onExit = vi.fn()) => tools.activateMeasurement({ click: measure, onExit, cancelChoices: () => false });
  const annotate = (editing = () => false) => tools.activateAnnotation({ onHit: annotation, onExit: vi.fn(), editing });
  return { tools, host, canvas, view, ordinary, measure, annotation, click, key, start, annotate, unmount };
}

describe("one inspection receiver per viewport", () => {
  it("routes ordinary → measurement → annotation → measurement → ordinary once, even after stale teardown", () => {
    const { tools, view, click, ordinary, measure, annotation, start, annotate } = setup();
    click();
    const exited = vi.fn();
    const stop = start(exited);
    const stale = view["inspectionTool"]!;
    click();
    const stopAnnotation = annotate();
    expect(exited).toHaveBeenCalledOnce();
    stop();
    stale({} as PointerEvent);
    click();
    const end = start();
    stopAnnotation();
    click();
    end();
    end();
    click();
    expect(ordinary).toHaveBeenCalledTimes(2);
    expect(ordinary).toHaveBeenCalledWith(expect.objectContaining({ additive: true }));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(annotation).toHaveBeenCalledOnce();
    expect(view.pickInspectionHit).toHaveBeenCalledOnce();
    expect(view.pick).toHaveBeenCalledTimes(2);
    expect(tools.active).toBeNull();
  });

  it("retires the old callback before cleanup and resists repeated start and stop", () => {
    const { click, view, start, annotate, measure, annotation } = setup();
    for (let i = 0; i < 50; i++) {
      const end = start(vi.fn(() => expect(view["inspectionTool"]).toBeNull()));
      const done = annotate();
      end();
      click();
      done();
    }
    expect(measure).not.toHaveBeenCalled();
    expect(annotation).toHaveBeenCalledTimes(50);
  });

  it("releases the annotation callback on model clear, including a late exit after switching models", () => {
    const { tools, view, click, ordinary, start, measure } = setup();
    const onExit = vi.fn();
    const onHit = vi.fn();
    const old = tools.activateAnnotation({ onHit, onExit, editing: () => false });
    view.engine.nodes.length = 0;
    tools.sceneChanged();
    expect(onExit).toHaveBeenCalledOnce();
    click();
    expect(ordinary).toHaveBeenCalledOnce();
    expect(onHit).not.toHaveBeenCalled();
    start();
    old();
    click();
    expect(measure).toHaveBeenCalledOnce();
  });

  it("cancels candidate choices first, leaves persistent clipping up, then hands Esc to its panel", () => {
    const { tools, key, ordinary, click } = setup();
    const close = vi.fn(() => true);
    tools.registerSection({ pointerId: () => null, cancelDrag: vi.fn(), onKeyDown: close });
    click();
    expect(ordinary).toHaveBeenCalledOnce();
    const exit = vi.fn();
    tools.activateMeasurement({ click: vi.fn(), onExit: exit, cancelChoices: vi.fn().mockReturnValueOnce(true) });
    expect(key()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(key()).toBe(true);
    expect(exit).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(key()).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps the latest section registration when an old cleanup reuses the same callbacks", () => {
    const { tools, start, key, unmount } = setup();
    const exit = vi.fn();
    start(exit);
    let pointer: number | null = 7;
    const section = {
      pointerId: () => pointer,
      cancelDrag: vi.fn(() => { pointer = null; }),
      onKeyDown: vi.fn(() => true),
    };
    const releaseOld = tools.registerSection(section);
    const releaseCurrent = tools.registerSection(section);
    releaseOld();
    expect(key()).toBe(true);
    expect(section.cancelDrag).toHaveBeenCalledExactlyOnceWith("escape");
    expect(exit).not.toHaveBeenCalled();
    expect(tools.active).toBe("measurement");

    releaseOld();
    expect(key("X")).toBe(true);
    releaseCurrent();
    expect(key("X")).toBe(false);
    expect(section.onKeyDown).toHaveBeenCalledOnce();
    unmount();
  });

  it("respects editing, active modelling and the explicit pending-hole exception", () => {
    const { tools, annotate, key, start, click, measure } = setup();
    annotate(() => true);
    expect(key()).toBe(false);
    tools.setBlocked(true, false);
    expect(tools.active).toBeNull();
    start();
    expect(key()).toBe(false);
    tools.setBlocked(false, true);
    annotate();
    expect(tools.active).toBeNull();
    let preview = true;
    activateMeasurement({ blocked: false, placingHole: true }, () => {
      preview = false;
      tools.setBlocked(false, false);
    }, () => {
      expect(preview).toBe(false);
      start();
    });
    click();
    expect(measure).toHaveBeenCalledOnce();
  });

  it.each([
    ["range", true], ["checkbox", true], ["radio", true], ["button", true],
    ["text", false], ["number", false],
  ] as const)("routes Esc from input[type=%s] during a section drag without exiting measurement", (type, cancels) => {
    const { tools, host, start, key } = setup();
    Object.assign(host, {
      type,
      closest: (query: string) => query.split(",").some(s => s.trim() === "input") ? host : null,
    });
    start();
    const cancelDrag = vi.fn();
    tools.registerSection({ pointerId: () => 5, cancelDrag, onKeyDown: vi.fn() });

    expect(key()).toBe(cancels);
    if (cancels) expect(cancelDrag).toHaveBeenCalledExactlyOnceWith("escape");
    else expect(cancelDrag).not.toHaveBeenCalled();
    expect(tools.active).toBe("measurement");
  });

  it.each(["escape", "blur", "pointercancel"] as const)("cancels a captured 2 px gesture on %s without leaking its release", (reason) => {
    const { tools, host, canvas, view, key, start, measure, ordinary } = setup();
    const pointer = (name: string, x: number) => Object.assign(new Event(name), { pointerId: 5, button: 0, clientX: x, clientY: 5 });
    const detach = bindClickSelection({
      element: canvas, camera: new THREE.PerspectiveCamera(), controls: { target: new THREE.Vector3(), update: vi.fn() },
      onClick: event => view["dispatchViewportClick"](event),
    });
    start();
    let id: number | null = 5;
    const cancelDrag = vi.fn(() => { id = null; });
    tools.registerSection({ pointerId: () => id, cancelDrag, onKeyDown: vi.fn() });
    canvas.dispatchEvent(pointer("pointerdown", 4));
    if (reason === "escape") expect(key()).toBe(true);
    else host.dispatchEvent(pointer(reason, 6));
    canvas.dispatchEvent(pointer("pointerup", 6));
    expect(cancelDrag).toHaveBeenCalledWith(reason);
    expect(tools.active).toBe("measurement");
    expect(measure).not.toHaveBeenCalled();
    expect(ordinary).not.toHaveBeenCalled();
    canvas.dispatchEvent(pointer("pointerdown", 4));
    canvas.dispatchEvent(pointer("pointerup", 6));
    expect(measure).toHaveBeenCalledOnce();
    detach();
  });

  it("detaches on unmount and survives StrictMode setup/cleanup/setup without extra callbacks", () => {
    const { tools, view, host, unmount, start, key, click, ordinary } = setup();
    start();
    unmount();
    const off = tools.mount(view, host);
    start();
    unmount();
    expect(key()).toBe(true);
    expect(key()).toBe(false);
    off();
    click();
    expect(ordinary).toHaveBeenCalledOnce();
    expect(key()).toBe(false);
  });
});

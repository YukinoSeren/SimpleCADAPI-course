import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import fixture from "../../../test/fixtures/preview_state/pair.json";
import { ExplodeStepsPanel } from "@/components/ExplodeStepsPanel";
import type { ExplodeView } from "@/scene/explode-player";
import { PreviewStateStore } from "./preview-state";
import { explodeKeyAction, explodeSourceOf, frameContextOf } from "./useExplodeSteps";

type Wire = Record<string, unknown>;
const wire = (name: keyof typeof fixture, changes: Wire = {}): Wire => ({ ...structuredClone(fixture[name]), ...changes });

/** A page connected to server A that holds *name* and, when `shown`, shows its model. */
function page(name: keyof typeof fixture, shown = true, changes: Wire = {}): PreviewStateStore {
  const store = new PreviewStateStore();
  store.setConnected(true);
  store.acceptInstance(fixture.bound.server_instance_id);
  expect(store.receive(wire(name, changes))).toBe("applied");
  if (shown) store.viewportApplied(store.state);
  return store;
}

describe("the plan the viewport plays", () => {
  it("is the ready plan of the model on screen, pending binding included", () => {
    for (const name of ["bound", "pending"] as const) {
      const { source, notice } = explodeSourceOf(page(name));
      expect(source?.plan.leaves, name).toEqual([["lid"]]);
      expect(notice).toBeNull();
    }
    // a pending and a confirmed binding of one publish are the same model: the step survives the confirmation
    expect(explodeSourceOf(page("pending")).source?.modelKey).toBe(explodeSourceOf(page("bound")).source?.modelKey);
    expect(explodeSourceOf(page("bound", true, { model_publish_id: 2, binding_id: "server-a:1.1.2" })).source?.modelKey)
      .not.toBe(explodeSourceOf(page("bound")).source?.modelKey);
  });

  it("is nothing while the viewport shows another model, or the model has no usable plan", () => {
    expect(explodeSourceOf(page("bound", false))).toEqual({ source: null, notice: null });
    for (const name of ["opened", "kernel", "failed", "partial"] as const) expect(explodeSourceOf(page(name)), name).toEqual({ source: null, notice: null });
    const store = page("bound");
    store.setConnected(false); // the stream closed: the replayed model must be shown again
    expect(explodeSourceOf(store).source).toBeNull();
  });

  it("says why an invalid plan is not played", () => {
    expect(explodeSourceOf(page("invalid_plan"))).toEqual({
      source: null,
      notice: { kind: "invalid", error: { code: "unknown-path", message: "step 1 ('move-lid'), path cover: no occurrence has this path", stepIndex: 0, stepId: "move-lid", path: ["cover"] } },
    });
  });
});

describe("the frame context", () => {
  it("names the session and binding of the model on screen, and nothing otherwise", () => {
    expect(frameContextOf(page("bound"), null)).toEqual({
      binding: {
        session: { serverInstanceId: "server-a", workspaceId: "workspace-1", notebookKey: "pair.py", activationEpoch: 1, kernelEpoch: 1, modelPublishId: 1 },
        bindingId: fixture.bound.binding_id,
        bindingStatus: "ready",
      },
      explode: null,
    });
    expect(frameContextOf(page("pending"), null).binding?.bindingStatus).toBe("pending");
    expect(frameContextOf(page("bound", false), null)).toEqual({ binding: null, explode: null });
    expect(frameContextOf(new PreviewStateStore(), null)).toEqual({ binding: null, explode: null });
  });
});

describe("the panel", () => {
  const ready = (changes: Partial<Extract<ExplodeView, { status: "ready" }>> = {}): ExplodeView => ({
    status: "ready", planRevision: "sha256:x", assemblyId: "pair", target: 0, stepCount: 2, phase: "assembled",
    label: null, description: null, blocked: false, ...changes,
  });
  const html = (state: ExplodeView, notice: Parameters<typeof ExplodeStepsPanel>[0]["notice"] = null) =>
    renderToStaticMarkup(createElement(ExplodeStepsPanel, { state, notice, onRequest: () => {} }));
  const disabled = (markup: string, label: string) => {
    const tag = markup.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
    if (!tag) throw new Error(`no button ${label}`);
    return tag.includes('disabled=""');
  };

  it("shows the assembled state 0/N and allows only the next step", () => {
    const markup = html(ready());
    expect(markup).toContain("Assembled 0/2");
    expect(markup).toContain('role="toolbar"');
    expect(disabled(markup, "Reset explode")).toBe(true);
    expect(disabled(markup, "Previous step")).toBe(true);
    expect(disabled(markup, "Next step")).toBe(false);
  });

  it("shows the step, its label and description, and stops at the last step", () => {
    const markup = html(ready({ target: 2, phase: "exploded", label: "move bolt b", description: "out of the plate" }));
    expect(markup).toContain("Step 2/2");
    expect(markup).toContain("move bolt b");
    expect(markup).toContain("out of the plate");
    expect(disabled(markup, "Next step")).toBe(true);
    expect(disabled(markup, "Previous step")).toBe(false);
    expect(disabled(markup, "Reset explode")).toBe(false);
    expect(html(ready({ target: 1, phase: "transition" }))).toContain('aria-busy="true"');
  });

  it("disables every control while another tool is in use", () => {
    const markup = html(ready({ target: 0, blocked: true }));
    for (const label of ["Reset explode", "Previous step", "Next step"]) expect(disabled(markup, label), label).toBe(true);
    expect(markup).toContain("Explode steps wait while another tool is in use.");
  });

  it("says why a plan is not played, and shows nothing without a plan", () => {
    expect(html({ status: "none" })).toBe("");
    expect(html({ status: "unbound", planRevision: "sha256:x", error: "no drawn part has path cover" }))
      .toContain("The explode plan does not match the parts on screen: no drawn part has path cover");
    expect(html({ status: "none" }, { kind: "invalid", error: { code: "unknown-path", message: "step 1 ('move-lid'), path cover: no occurrence has this path", stepId: "move-lid", path: ["cover"] } }))
      .toContain("The explode plan was not applied: step 1 (&#x27;move-lid&#x27;), path cover: no occurrence has this path</p>");
  });

  it("steps by keys while focused: arrows and page keys, Home resets", () => {
    expect(["ArrowRight", "ArrowDown", "PageDown"].map(explodeKeyAction)).toEqual(["next", "next", "next"]);
    expect(["ArrowLeft", "ArrowUp", "PageUp"].map(explodeKeyAction)).toEqual(["previous", "previous", "previous"]);
    expect(explodeKeyAction("Home")).toBe("reset");
    expect(explodeKeyAction("Escape")).toBeNull(); // Escape stays with the measurement tool (M-03)
  });
});

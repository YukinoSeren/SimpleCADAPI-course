import { describe, expect, it, vi } from "vitest";

import fixture from "../../../test/fixtures/preview_state/pair.json";
import { isNewerOrSame, parsePreviewState, PreviewStateStore, type PreviewState } from "./preview-state";

type Wire = Record<string, unknown>;
const wire = (name: keyof typeof fixture, changes: Wire = {}): Wire => ({ ...structuredClone(fixture[name]), ...changes });

function state(name: keyof typeof fixture, changes: Wire = {}): PreviewState {
  const parsed = parsePreviewState(wire(name, changes));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

describe("the state the server sends (fixture made by the server's own code)", () => {
  it("reads every state of the fixture", () => {
    for (const name of Object.keys(fixture) as (keyof typeof fixture)[]) expect(parsePreviewState(wire(name)).ok, name).toBe(true);
    const bound = state("bound");
    expect([bound.publishStatus, bound.bindingStatus, bound.planStatus]).toEqual(["complete", "ready", "ready"]);
    const pending = state("pending");
    expect([pending.publishStatus, pending.bindingStatus, pending.bindingId]).toEqual(["complete", "pending", bound.bindingId]);
    expect(bound.plan?.leaves).toEqual([["lid"]]);
    expect(bound.plan?.steps[0].offsetsMm).toEqual([[20, 0, 0]]);
    expect(state("invalid_plan").planError).toEqual({
      code: "unknown-path",
      message: "step 1 ('move-lid'), path cover: no occurrence has this path",
      stepIndex: 0,
      stepId: "move-lid",
      path: ["cover"],
    });
  });

  it.each<[string, Wire]>([
    ["another schema", { schema: "sca-preview-state-3" }],
    ["a negative epoch", { activation_epoch: -1 }],
    ["a fractional sequence", { transport_seq: 1.5 }],
    ["an unknown status", { publish_status: "fine" }],
    ["a binding id without a ready binding", { binding_status: "display_only" }],
    ["a ready binding without an id", { binding_id: null }],
    ["a ready binding of a partial publish", { publish_status: "partial" }],
    ["a pending binding without an id", { binding_status: "pending", binding_id: null }],
    ["a pending binding of a failed publish", { binding_status: "pending", publish_status: "failed" }],
    ["a plan whose revision differs", { plan_revision: "sha256:other" }],
    ["a ready plan that is not one", { plan: { format: "x" } }],
    ["a waiting plan that carries one", { plan_status: "waiting" }],
  ])("refuses %s", (_, changes) => {
    expect(parsePreviewState(wire("bound", changes)).ok).toBe(false);
  });

  it("refuses an invalid plan that does not say why", () => {
    expect(parsePreviewState(wire("invalid_plan", { plan_error: null })).ok).toBe(false);
    expect(parsePreviewState(wire("failed", { plan_error: { code: "x", message: "y" } })).ok).toBe(false);
  });
});

describe("ordering", () => {
  it("drops an older sequence, activation or kernel of the same server and keeps the same sequence again", () => {
    const held = state("bound");
    expect(isNewerOrSame(held, state("kernel"))).toBe(false); // an older sequence
    expect(isNewerOrSame(held, held)).toBe(true); // a replay or a resync
    expect(isNewerOrSame(held, state("bound", { transport_seq: 9, activation_epoch: 0 }))).toBe(false);
    expect(isNewerOrSame(state("bound", { kernel_epoch: 2 }), state("bound", { transport_seq: 9, kernel_epoch: 1 }))).toBe(false);
    expect(isNewerOrSame(held, state("failed"))).toBe(true);
  });

  it("starts over with a new server instance (seq 1 after seq 100)", () => {
    const old = state("bound", { transport_seq: 100 });
    expect(isNewerOrSame(old, state("opened", { server_instance_id: "server-b" }))).toBe(true);
  });
});

const SERVER_A = fixture.bound.server_instance_id;
const BOUND_SEQ = fixture.bound.transport_seq;

/** A page whose connection is open and whose `hello` announced *instance*. */
function connected(instance: string = SERVER_A): PreviewStateStore {
  const store = new PreviewStateStore();
  store.setConnected(true);
  store.acceptInstance(instance);
  return store;
}

describe("the state the viewport shows", () => {
  it("is the held state once its model is on screen, whatever its binding, and null otherwise", () => {
    const store = connected();
    expect(store.shownState()).toBeNull();
    store.receive(wire("pending"));
    expect(store.shownState()).toBeNull(); // the bytes are not on screen yet
    store.viewportApplied(store.state);
    expect(store.shownState()).toBe(store.state); // pending: shown, not queryable
    expect(store.gate()).toEqual({ allowed: false, reason: "binding" });
    store.receive(wire("bound"));
    expect(store.shownState()).toBe(store.state);
    store.receive(wire("bound", { transport_seq: 8, model_publish_id: 9, binding_id: `${SERVER_A}:1.1.9` }));
    expect(store.shownState()).toBeNull(); // a new model, not shown yet
    store.viewportApplied(store.state);
    store.viewportCleared();
    expect(store.shownState()).toBeNull();
    store.viewportApplied(store.state);
    store.acceptInstance("server-b"); // another server announced: its states only
    expect(store.shownState()).toBeNull();
  });
});

describe("the gate for exact queries", () => {
  it("opens only for a complete model whose binding was confirmed and that the viewport shows", () => {
    const store = connected();
    expect(store.gate()).toEqual({ allowed: false, reason: "no-state" });
    expect(store.receive(wire("kernel"))).toBe("applied");
    expect(store.gate()).toEqual({ allowed: false, reason: "publish" });
    expect(store.receive(wire("pending"))).toBe("applied");
    store.viewportApplied(store.state); // the model is on screen...
    expect(store.gate()).toEqual({ allowed: false, reason: "binding" }); // ...but its binding is not confirmed
    expect(store.receive(wire("bound"))).toBe("applied"); // the confirmation: one state frame, same model
    expect(store.gate()).toMatchObject({ allowed: true, state: { bindingId: fixture.bound.binding_id } });
  });

  it("waits for the viewport when the confirmation comes first", () => {
    const store = connected();
    expect(store.receive(wire("pending"))).toBe("applied");
    expect(store.receive(wire("bound"))).toBe("applied");
    expect(store.gate()).toEqual({ allowed: false, reason: "viewport" }); // the bytes are not on screen yet
    store.viewportApplied(store.state);
    expect(store.gate()).toMatchObject({ allowed: true, state: { bindingId: fixture.bound.binding_id } });
  });

  it("closes on a failure, a partial model, a lost stream, a new kernel and a new activation", () => {
    const cases: [string, (store: PreviewStateStore) => void, string][] = [
      ["failure", (s) => s.receive(wire("failed")), "publish"],
      ["partial", (s) => s.receive(wire("partial")), "publish"],
      ["stream lost", (s) => s.setConnected(false), "disconnected"],
      ["new kernel", (s) => s.receive(wire("kernel", { transport_seq: 50, kernel_epoch: 2 })), "publish"],
      ["new activation", (s) => s.receive(wire("opened", { transport_seq: 50, activation_epoch: 2 })), "publish"],
      ["notebook opening", (s) => s.viewportCleared(), "viewport"],
      ["state that does not check out", (s) => s.receive({ schema: "nonsense" }), "viewport"],
    ];
    for (const [name, step, reason] of cases) {
      const store = connected();
      store.receive(wire("bound"));
      store.viewportApplied(store.state);
      step(store);
      expect(store.gate(), name).toEqual({ allowed: false, reason });
    }
  });

  it("does not reopen on an older frame or on a state the viewport never showed", () => {
    const store = connected();
    store.receive(wire("bound"));
    const bound = store.state;
    store.receive(wire("failed"));
    expect(store.receive(wire("bound"))).toBe("stale"); // a late frame of the earlier model
    store.viewportApplied(bound); // a load that finished for the earlier state
    expect(store.gate()).toEqual({ allowed: false, reason: "publish" });
    // the new complete publish: open once its bytes are shown
    store.receive(wire("bound", { transport_seq: 8, model_publish_id: 9, binding_id: `${SERVER_A}:1.1.9` }));
    expect(store.gate()).toEqual({ allowed: false, reason: "viewport" });
    store.viewportApplied(store.state);
    expect(store.gate().allowed).toBe(true);
  });

  it("after a reconnect waits for the replayed model to be shown again", () => {
    const store = connected();
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    store.setConnected(false);
    store.setConnected(true);
    expect(store.gate()).toEqual({ allowed: false, reason: "no-state" }); // no hello on this connection yet
    store.acceptInstance(SERVER_A); // the same server answers again
    expect(store.gate()).toEqual({ allowed: false, reason: "viewport" });
    expect(store.receive(wire("bound"))).toBe("applied"); // the replay: same sequence
    store.viewportApplied(store.state);
    expect(store.gate().allowed).toBe(true);
  });

  it("keeps the gate open across a plan edit of the same model", () => {
    const store = connected();
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    store.receive(wire("bound", { transport_seq: BOUND_SEQ + 1, plan_status: "absent", plan_revision: null, plan: null }));
    expect(store.gate().allowed).toBe(true);
  });

  it("a server that sends no state shows its model and allows nothing", () => {
    // an older server: its hello names no instance, and its preview frames carry no state
    const store = connected();
    store.acceptInstance(null);
    expect(store.receive(undefined)).toBe("legacy"); // App.tsx loads the bytes for anything but stale or foreign
    expect(store.gate()).toEqual({ allowed: false, reason: "no-state" });
  });

  it("tells its subscribers of every change", () => {
    const store = new PreviewStateStore();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.setConnected(true);
    store.acceptInstance(SERVER_A);
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    expect(listener).toHaveBeenCalledTimes(4);
    stop();
    store.receive(wire("failed"));
    expect(listener).toHaveBeenCalledTimes(4);
  });
});

describe("the server instance of the current connection", () => {
  const SERVER_B = "server-b";
  const ofB = (name: keyof typeof fixture, changes: Wire = {}): Wire =>
    wire(name, { server_instance_id: SERVER_B, ...changes, ...(fixture[name].binding_id ? { binding_id: `${SERVER_B}:1.1.1` } : {}) });

  it("keeps server B once B's state is taken, whatever a late frame of server A says", () => {
    // the reviewer's case: B's valid state, then a late frame of A (with a higher sequence than B's)
    const store = connected(SERVER_A);
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    store.setConnected(false); // A went away
    store.setConnected(true);
    store.acceptInstance(SERVER_B); // the new connection's hello
    expect(store.receive(ofB("pending", { transport_seq: 1 }))).toBe("applied");
    expect(store.receive(ofB("bound", { transport_seq: 2 }))).toBe("applied");
    const b = store.state;
    store.viewportApplied(b);
    expect(store.gate()).toMatchObject({ allowed: true, state: { serverInstanceId: SERVER_B } });
    expect(store.receive(wire("bound", { transport_seq: 100 }))).toBe("foreign"); // A, late
    expect(store.receive(wire("failed", { transport_seq: 101 }))).toBe("foreign");
    expect(store.state).toBe(b);
    expect(store.gate()).toMatchObject({ allowed: true, state: { serverInstanceId: SERVER_B } });
  });

  it("takes no state before the connection's hello, nor after the stream closed", () => {
    const store = new PreviewStateStore();
    store.setConnected(true);
    expect(store.receive(wire("bound"))).toBe("foreign"); // no hello yet
    expect(store.state).toBeNull();
    store.acceptInstance(SERVER_A);
    expect(store.receive(wire("bound"))).toBe("applied");
    store.setConnected(false);
    expect(store.receive(wire("failed"))).toBe("foreign"); // the old socket's last frame
    expect(store.state?.publishStatus).toBe("complete");
  });

  it("closes the gate when the next hello announces another instance, until that instance's model is shown", () => {
    const store = connected(SERVER_A);
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    store.setConnected(false);
    store.setConnected(true);
    store.acceptInstance(SERVER_B);
    expect(store.gate()).toEqual({ allowed: false, reason: "no-state" }); // A's state is held, B is announced
  });

  it("refuses every state of a server whose hello names no instance", () => {
    const store = connected(SERVER_A);
    store.acceptInstance(null);
    expect(store.receive(wire("bound"))).toBe("foreign");
  });
});

describe("in-flight invalidation token", () => {
  it("changes when the stream closes and reopens with the same binding replayed", () => {
    const store = connected(SERVER_A);
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    const before = store.invalidation;
    expect(store.gate().allowed).toBe(true);

    store.setConnected(false);
    store.setConnected(true);
    store.acceptInstance(SERVER_A);
    store.receive(wire("bound"));
    store.viewportApplied(store.state);

    expect(store.gate().allowed).toBe(true);
    expect(store.invalidation).toBeGreaterThan(before);
  });

  it("does not change for an unrelated plan-only state of the same binding", () => {
    const store = connected(SERVER_A);
    store.receive(wire("bound"));
    store.viewportApplied(store.state);
    const before = store.invalidation;
    store.receive(wire("bound", { transport_seq: BOUND_SEQ + 1 }));
    expect(store.invalidation).toBe(before);
  });
});

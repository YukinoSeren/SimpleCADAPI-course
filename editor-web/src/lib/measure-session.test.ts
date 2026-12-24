import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../../../test/fixtures/preview_state/pair.json";
import { queryMeasurements } from "./api";
import type { MeasureReply, MeasureRequest, MeasurementReading } from "./inspection-contracts";
import type { MeasurementCandidate } from "./measure-selection";
import { emptyMeasureState, MeasureSession, type MeasureState } from "./measure-session";
import { PreviewStateStore } from "./preview-state";

function candidate(nodeId: string, kind: MeasurementCandidate["kind"] = "edge"): MeasurementCandidate {
  const entityId = kind + "-1";
  return {
    nodeId, kind, entityId, instanceLabel: nodeId, pointWorld: [0, 0, 0], depth: 1, screenDistance: 1,
    hit: {
      nodeId, kind, entityId, occurrenceKey: "occ/" + nodeId, definitionBindingKey: "same-part",
      topologyToken: "raw/" + entityId, bindingId: fixture.bound.binding_id, sceneGeneration: 1,
      poseRevision: 1, worldPointM: [0, 0, 0], localCadPointMm: [0, 0, 0], assembledCadPointMm: [0, 0, 0],
    },
  };
}

const diameter: MeasurementReading = {
  id: "circle_diameter", status: "ready", value: 10, unit: "mm",
  anchors: [{ occurrence_key: "occ/a", assembled_cad_point_mm: [5, 0, 0] }],
};
const failure = { ok: false, error_code: "invalid_selection", message: "Reselect" } as const;
const success = { ok: true, measurements: [diameter] } as const;

function setup() {
  const preview = new PreviewStateStore();
  preview.setConnected(true);
  preview.acceptInstance(fixture.bound.server_instance_id);
  preview.receive(fixture.bound);
  preview.viewportApplied(preview.state);
  const view = { isHitCurrent: vi.fn(() => true) };
  const writes = vi.fn<(state: MeasureState) => void>();
  // Resolve even aborted requests, simulating an uncancellable response already in flight.
  const requests: {
    request: MeasureRequest; signal: AbortSignal;
    resolve: (value: MeasureReply) => void; reject: (reason: Error) => void;
  }[] = [];
  const session = new MeasureSession(view, preview, writes, (request, signal) =>
    new Promise((resolve, reject) => requests.push({ request, signal, resolve, reject })),
  );
  return { session, preview, view, writes, requests, last: () => writes.mock.lastCall?.[0] };
}

describe("measurements over applied viewport hits", () => {
  it("waits on a single vertex or face, selects in click order and ignores changes to display pose", async () => {
    const { session, requests, last } = setup();
    for (const kind of ["vertex", "face"] as const) {
      session.setSelection([candidate("a", kind)]);
      expect(last()).toEqual({ status: "waiting", readings: [] });
      session.retry();
    }
    expect(requests).toHaveLength(0);
    const a = candidate("a");
    const b = candidate("b");
    session.setSelection([b, a]);
    a.hit!.poseRevision++;
    session.setSelection([b, a]);
    session.retry();
    expect(requests).toHaveLength(1);
    const { request, resolve } = requests[0];
    expect(request).toEqual({
      request_id: expect.any(Number), server_instance_id: fixture.bound.server_instance_id,
      activation_epoch: fixture.bound.activation_epoch, kernel_epoch: fixture.bound.kernel_epoch,
      binding_id: fixture.bound.binding_id,
      entities: ["b", "a"].map(name => ({
        occurrence_key: "occ/" + name, definition_binding_key: "same-part", kind: "edge", topology_token: "raw/edge-1",
      })),
    });
    expect(last()).toEqual({ status: "pending", readings: [] });
    resolve({ ...request, ...success });
    await Promise.resolve();
    expect(last()).toEqual({ status: "ready", readings: [diameter] });
    session.retry();
    session.setSelection([b, a]);
    expect(requests).toHaveLength(1);
    session.setSelection([a, b]);
    expect(requests).toHaveLength(2);
    expect(last()).toEqual({ status: "pending", readings: [] });
    session.setSelection([]);
    expect(last()).toEqual(emptyMeasureState);
  });

  it("reports the current classified error and recovers with a fresh request", async () => {
    const { session, requests, last } = setup();
    session.setSelection([candidate("a")]);
    requests[0].resolve({ ...requests[0].request, ...failure });
    await Promise.resolve();
    expect(last()).toEqual({ status: "error", readings: [], error: failure.message });
    session.retry();
    expect(last()).toEqual({ status: "pending", readings: [] });
    requests[1].resolve({ ...requests[1].request, ...success });
    await Promise.resolve();
    expect(last()).toEqual({ status: "ready", readings: [diameter] });
    session.dispose();
    session.setSelection([candidate("a")]);
    expect(requests).toHaveLength(2);
  });

  it("rejects unbound, incomplete, duplicate, mismatched and stale hits before dispatch", () => {
    const { session, requests, last, preview, view } = setup();
    const a = candidate("a");
    for (const hit of [undefined, ...[
      { bindingId: null }, { bindingId: "" }, { bindingId: "old" }, { kind: undefined },
      { topologyToken: undefined }, { topologyToken: "" }, { nodeId: "other" }, { entityId: "face-2" },
    ].map(fields => ({ ...a.hit!, ...fields }))]) {
      session.setSelection([{ ...a, hit }]);
      expect(last()?.status).toBe("error");
      expect(last()?.retryable).toBe(false);
    }
    session.setSelection([a, a]);
    view.isHitCurrent.mockReturnValueOnce(false);
    session.setSelection([a]);
    preview.viewportCleared();
    session.setSelection([a]);
    expect(requests).toHaveLength(0);
  });

  it("retains the valid row while retrying a failed minimum distance", async () => {
    const { session, requests, last } = setup();
    const centers: MeasurementReading = { ...diameter, id: "circle_center_distance", value: 24 };
    const failed: MeasurementReading = { id: "minimum_distance", status: "solve_failed", message: "No points", retryable: true };
    session.setSelection([candidate("a"), candidate("b")]);
    requests[0].resolve({ ...requests[0].request, ok: true, measurements: [centers, failed] });
    await Promise.resolve();
    expect(last()).toEqual({ status: "ready", readings: [centers, failed] });
    session.retry();
    expect(last()).toEqual({ status: "pending", readings: [centers] });
    requests[1].reject(new Error("network"));
    await Promise.resolve();
    expect(last()).toMatchObject({ status: "error", readings: [centers] });
    session.retry();
    const distance = { ...diameter, id: "minimum_distance", value: 21.3 };
    requests[2].resolve({ ...requests[2].request, ok: true, measurements: [centers, distance] });
    await Promise.resolve();
    expect(last()).toEqual({ status: "ready", readings: [centers, distance] });
    expect(new Set(requests.map(item => item.request.request_id)).size).toBe(3);
  });

  it.each(["success", "failure", "rejection"])("discards a late %s after cancellation or session changes", async result => {
    for (const action of ["clear", "dispose", "reselect", "reverse", "rebind", "new-kernel", "stale-hit", "disconnect"]) {
      const { session, requests, writes, preview, view } = setup();
      const selected = [candidate("a"), candidate("b")];
      session.setSelection(selected);
      const old = requests[0];
      switch (action) {
        case "clear": session.clear(); break;
        case "dispose": session.dispose(); break;
        case "reselect": session.clear(); session.setSelection(selected); break;
        case "reverse": session.setSelection([...selected].reverse()); break;
        case "rebind": preview.receive({ ...fixture.bound, binding_id: "new" }); break;
        case "new-kernel":
          preview.receive({ ...fixture.bound, kernel_epoch: fixture.bound.kernel_epoch + 1 });
          preview.viewportApplied(preview.state);
          break;
        case "stale-hit": view.isHitCurrent.mockReturnValue(false); break;
        case "disconnect": preview.setConnected(false); break;
      }
      if (requests.length > 1) {
        expect(requests[1].request.request_id).not.toBe(old.request.request_id);
        requests[1].resolve({ ...requests[1].request, ok: true, measurements: [{ ...diameter, value: 8 }] });
        await Promise.resolve();
        expect(writes.mock.lastCall?.[0].readings[0]).toMatchObject({ value: 8 });
      }
      if (["clear", "dispose", "reselect", "reverse"].includes(action)) expect(old.signal.aborted).toBe(true);
      writes.mockClear();
      if (result === "rejection") old.reject(new Error("late network error"));
      else old.resolve({ ...old.request, ...(result === "success" ? success : failure) });
      await Promise.resolve();
      expect(writes, action).not.toHaveBeenCalled();
    }
  });

  it("never accepts unrelated echoed identities or error details", async () => {
    for (const message of [success, failure]) {
      for (const field of ["request_id", "binding_id", "kernel_epoch", "entities"]) {
        const { session, requests, last } = setup();
        session.setSelection([candidate("a"), candidate("b")]);
        const { request, resolve } = requests[0];
        const wrong = { request_id: -1, binding_id: "old", kernel_epoch: 99, entities: [...request.entities].reverse() };
        resolve({ ...request, ...message, [field]: wrong[field as keyof typeof wrong] });
        await Promise.resolve();
        expect(last()?.readings).toEqual([]);
        expect(last()?.error).not.toBe(failure.message);
      }
    }
  });
});

describe("POST /api/measure", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the precise operands and decodes both HTTP success and classified errors", async () => {
    const { session, requests } = setup();
    session.setSelection([candidate("a")]);
    const { request, signal } = requests[0];
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const [status, result] of [[200, success], [400, failure]] as const) {
      const wire = { ...request, ...result };
      fetch.mockResolvedValueOnce(Response.json(wire, { status }));
      await expect(queryMeasurements(request, signal)).resolves.toEqual(wire);
      expect(fetch).toHaveBeenLastCalledWith("/api/measure", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal, body: JSON.stringify(request),
      });
    }
    fetch.mockResolvedValueOnce(Response.json({ ...request, ...success }, { status: 500 }));
    await expect(queryMeasurements(request, signal)).rejects.toThrow();
    fetch.mockResolvedValueOnce(Response.json({ ok: true, measurements: [] }));
    await expect(queryMeasurements(request, signal)).rejects.toThrow();
  });
});

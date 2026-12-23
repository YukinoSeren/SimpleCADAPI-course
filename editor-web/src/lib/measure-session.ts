import type { SceneView } from "@/scene/scene-view";
import { queryMeasurements } from "./api";
import {
  inspectionMeasureOperand, inspectionReplyMatches, isInspectionPayload,
  type MeasurementReading, type MeasureOperand, type MeasureReply, type MeasureRequest,
} from "./inspection-contracts";
import type { MeasurementCandidate } from "./measure-selection";
import type { PreviewStateStore } from "./preview-state";

export type MeasureState = {
  status: "idle" | "waiting" | "pending" | "ready" | "error";
  readings: readonly MeasurementReading[];
  error?: string;
  retryable?: boolean;
};

export const emptyMeasureState: MeasureState = { status: "idle", readings: [] };
const unavailable = "Measurement unavailable. Reselect the entities.";
const requestFailed = "Measurement request failed. Retry.";

// Do not reuse a request number when the tool is closed and immediately reopened.
let nextRequestId = 1;

// Compare the live selection with the issued identity using the contract's ordered operand checks.
function sameRequest(issued: MeasureRequest, current: MeasureRequest | null): boolean {
  return inspectionReplyMatches(issued, current, { ...issued, ok: true });
}

/** One selection owner. The hook retires it synchronously when the tool or applied binding changes. */
export class MeasureSession {
  private selected: readonly MeasurementCandidate[] = [];
  private issued: MeasureRequest | null = null;
  private controller: AbortController | null = null;
  private state = emptyMeasureState;
  private disposed = false;

  constructor(
    private readonly view: Pick<SceneView, "isHitCurrent">,
    private readonly preview: PreviewStateStore,
    private readonly onChange: (state: MeasureState) => void,
    private readonly query = queryMeasurements,
  ) {}

  setSelection(selected: readonly MeasurementCandidate[]): void {
    if (this.disposed) return;
    if (!selected.length) return this.clear();
    this.selected = [...selected];
    const request = this.currentRequest(this.issued?.request_id ?? nextRequestId);
    // Hover, candidate prompts, transport replays and display-only updates are not new queries.
    if (this.issued && sameRequest(this.issued, request)) return;
    this.retire();
    if (!request) return this.publish({ status: "error", readings: [], error: unavailable, retryable: false });
    if (selected.length === 1 && selected[0].kind !== "edge") {
      return this.publish({ status: "waiting", readings: [] });
    }
    void this.run(request, []);
  }

  retry(): void {
    if (!this.issued || this.state.status === "pending") return;
    if (this.state.status !== "error" && !this.state.readings.some(row => row.status === "solve_failed" && row.retryable)) return;
    const request = this.currentRequest(this.issued.request_id);
    if (!request || !sameRequest(this.issued, request)) return this.clear();
    void this.run(request, this.state.readings.filter(row => row.status === "ready"));
  }

  clear(): void {
    this.retire();
    this.selected = [];
    if (!this.disposed && this.state !== emptyMeasureState) this.publish(emptyMeasureState);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private publish(state: MeasureState): void {
    this.state = state;
    this.onChange(state);
  }

  private retire(): void {
    this.issued = null;
    this.controller?.abort();
    this.controller = null;
  }

  /** Rebuild from confirmed hits, never from a new pick or a cached preview snapshot. */
  private currentRequest(requestId: number): MeasureRequest | null {
    const gate = this.preview.gate();
    if (!gate.allowed || !gate.state.bindingId) return null;
    const entities: MeasureOperand[] = [];
    for (const { hit, nodeId, entityId, kind } of this.selected) {
      if (!hit || hit.bindingId !== gate.state.bindingId || !this.view.isHitCurrent(hit) ||
          hit.nodeId !== nodeId || hit.entityId !== entityId || hit.kind !== kind) return null;
      const operand = inspectionMeasureOperand(hit);
      if (!operand || entities.some(other => other.occurrence_key === operand.occurrence_key &&
          other.kind === operand.kind && other.topology_token === operand.topology_token)) return null;
      entities.push(operand);
    }
    const request = {
      server_instance_id: gate.state.serverInstanceId,
      activation_epoch: gate.state.activationEpoch,
      kernel_epoch: gate.state.kernelEpoch,
      binding_id: gate.state.bindingId,
      request_id: requestId,
      entities,
    };
    return isInspectionPayload("measure_request", request) ? request : null;
  }

  private async run(request: MeasureRequest, readings: readonly MeasurementReading[]): Promise<void> {
    const issued = { ...request, request_id: nextRequestId++ };
    const controller = new AbortController();
    this.controller = controller;
    this.issued = issued;
    this.publish({ status: "pending", readings });
    if (this.issued !== issued) return;
    let reply: MeasureReply | null;
    try {
      reply = await this.query(issued, controller.signal);
    } catch {
      reply = null;
    }
    // An aborted fetch can still settle after a new selection, binding or tool has taken over.
    if (this.issued !== issued) return;
    this.controller = null;
    const current = this.currentRequest(issued.request_id);
    if (!sameRequest(issued, current)) return;
    if (!reply || !inspectionReplyMatches(issued, current, reply)) {
      this.publish({ status: "error", readings, error: requestFailed });
    } else if (!reply.ok) {
      this.publish({ status: "error", readings, error: reply.message });
    } else {
      this.publish({ status: "ready", readings: reply.measurements });
    }
  }
}

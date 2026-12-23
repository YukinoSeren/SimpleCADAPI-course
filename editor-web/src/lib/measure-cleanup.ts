import { frameIdentity, type FrameIdentity } from "@/scene/presented-frame";
import type { SceneView } from "@/scene/scene-view";

type FrameSource = Pick<SceneView["engine"], "domElement" | "onFramePresented" | "requestFrame">;
type Cleanup = Readonly<{
  status: "never" | "active" | "pending" | "clean";
  session: number;
  frame: Readonly<FrameIdentity> | null;
}>;

/** IA-05/06 can read this snapshot without subscribing to every camera frame. */
export class MeasurementCleanup {
  private engine?: FrameSource;
  private off?: () => void;
  private state: Cleanup = Object.freeze({ status: "never", session: 0, frame: null });
  readonly read = () => this.state;

  mount(engine: FrameSource) {
    this.engine = engine;
    this.publish("never");
    return () => {
      this.off?.();
      this.off = undefined;
      delete engine.domElement.dataset.measurementCleanup;
      this.engine = undefined;
    };
  }

  start() {
    this.off?.();
    this.off = undefined;
    this.publish("active");
  }

  exit() {
    if (this.state.status === "active") this.publish("pending");
  }

  // Called by the parent effect after Viewport's effect has replaced measurement highlights.
  afterOverlays() {
    const pending = this.state;
    const engine = this.engine;
    if (!engine || pending.status !== "pending" || this.off) return;
    this.off = engine.onFramePresented(frame => {
      if (pending !== this.state || engine !== this.engine) return;
      this.off?.();
      this.off = undefined;
      this.publish("clean", Object.freeze(frameIdentity(frame)));
    });
    engine.requestFrame();
  }

  private publish(status: Cleanup["status"], frame: Cleanup["frame"] = null) {
    const session = this.state.session + Number(status === "active");
    this.state = Object.freeze({ status, session, frame });
    if (this.engine) this.engine.domElement.dataset.measurementCleanup = JSON.stringify(this.state);
  }
}

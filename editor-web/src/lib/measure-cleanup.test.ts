import { expect, it, vi } from "vitest";
import type { PresentedFrame } from "@/scene/presented-frame";
import { MeasurementCleanup } from "./measure-cleanup";

it("records exactly the first submitted frame after overlay disposal, never a stale callback or a prior session", () => {
  const listeners: ((frame: PresentedFrame) => void)[] = [];
  const engine = {
    requestFrame: vi.fn(), domElement: { dataset: {} } as HTMLCanvasElement,
    onFramePresented: (cb: (frame: PresentedFrame) => void) => { listeners.push(cb); return vi.fn(); },
  };
  const record = new MeasurementCleanup();
  record.mount(engine);
  expect(record.read().status).toBe("never");
  record.start();
  expect(record.read().status).toBe("active");
  record.exit();
  expect(record.read().status).toBe("pending");
  expect(listeners).toHaveLength(0);
  record.afterOverlays();
  record.start();
  const frame = { frameId: 13, viewportGeneration: 2 } as PresentedFrame;
  listeners[0](frame);
  expect(record.read().status).toBe("active");
  record.exit();
  record.afterOverlays();
  record.afterOverlays();
  expect(engine.requestFrame).toHaveBeenCalledTimes(2);
  listeners[1](frame);
  listeners[1]({ ...frame, frameId: 15 });
  expect(record.read()).toMatchObject({ status: "clean", session: 2, frame: { frameId: 13, viewportGeneration: 2 } });
  expect(Object.isFrozen(record.read().frame)).toBe(true);
});

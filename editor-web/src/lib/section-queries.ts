import type { PreviewStateStore } from './preview-state';
import {
  bindingIdentityFromPreviewState,
  sameLocalSectionPlane,
  SectionContourController,
  type CancelDragOptions,
  type SectionContourState,
  type SectionPlaneLocal,
  type SectionSamplingOptions,
} from './section';
import { querySectionContours } from './section-transport';
import { SectionContourLayer } from '../scene/section-contour-layer';
import type { SceneView } from '../scene/scene-view';

/** One contour session per editor viewport. The clip drives previews, only commit() sends a query. */
export class SectionQueries {
  private readonly controller = new SectionContourController({ transport: querySectionContours, source: 'formal' });
  private readonly layer: SectionContourLayer;
  private readonly stopPreview: () => void;
  private readonly stopClip: () => void;
  private lastLocalPlane: SectionPlaneLocal | null = null;

  constructor(private readonly view: SceneView, private readonly preview: PreviewStateStore) {
    this.layer = new SectionContourLayer(view);
    this.layer.bindController(this.controller);
    this.stopPreview = preview.subscribe(() => this.sync());
    this.stopClip = view.onSectionClipChanged(() => this.sync());
    this.sync();
  }

  get state() {
    return this.controller.getState();
  }

  get presentedState() {
    return this.layer.presentedState;
  }

  subscribe(listener: (state: SectionContourState) => void) {
    return this.controller.subscribe(listener);
  }

  /** Read the plane actually applied by S-02, including any final normalization, at pointer-up. */
  commit(sampling?: SectionSamplingOptions): Promise<SectionContourState> {
    this.sync(true);
    return this.controller.commit(undefined, sampling);
  }

  /** Debounced commit (~120 ms) for wheel and keyboard nudges against the applied S-02 plane. */
  scheduleCommit(options?: { readonly debounceMs?: number; readonly sampling?: SectionSamplingOptions }): SectionContourState {
    this.sync(true);
    return this.controller.scheduleCommit(undefined, options);
  }

  /**
   * Cancel an in-progress drag and restore the last committed contour snapshot or re-query it.
   * Callers must restore the S-02 clip via `view.setSectionClip(lastCommitted)` BEFORE calling
   * `cancelDrag()` so `lastLocalPlane` and the visual clip stay aligned with the restored state.
   */
  cancelDrag(options?: CancelDragOptions): SectionContourState {
    return this.controller.cancelDrag(options);
  }

  private sync(committing = false): void {
    const gate = this.preview.gate();
    const binding = gate.allowed && this.view.engine.currentBindingId === gate.state.bindingId
      ? bindingIdentityFromPreviewState(gate.state) : null;
    this.controller.setBinding(binding);
    const clip = this.view.getSectionClip();
    if (!clip) {
      this.lastLocalPlane = null;
      this.controller.close();
      return;
    }

    // The renderer can reuse a node id on reload. S-03's clip comparison alone cannot
    // distinguish a different occurrence with that id, or a duplicate occurrence key.
    const key = this.view.engine.nodeOccurrence(clip.nodeId)?.occurrenceKey;
    const occurrenceKey = key && this.view.nodeIdForOccurrence(key) === clip.nodeId ? key : undefined;
    if (this.state.target && this.state.target.occurrence_key !== occurrenceKey) this.controller.close();
    // Compare S-02 snapshots directly. Re-normalizing an oblique unit normal can
    // change its last bit and incorrectly retire a query during a pose-only move.
    const plane = { origin_mm: clip.localOriginMm, normal: clip.localNormal };
    if (this.state.target?.nodeId === clip.nodeId && sameLocalSectionPlane(this.lastLocalPlane, plane)) return;
    this.lastLocalPlane = plane;
    this.controller.syncFromClipState(clip, {
      occurrenceKey,
      mode: committing && !occurrenceKey ? 'commit' : 'drag',
    });
  }

  dispose(): void {
    this.stopPreview();
    this.stopClip();
    this.layer.dispose();
    this.controller.dispose();
  }
}

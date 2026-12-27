import { t } from '../../i18n';
import { Matrix4 } from 'three';

import type { MeasurementCleanup } from '../../lib/measure-cleanup';
import type { InspectionGate } from '../../lib/preview-state';
import {
  bindingIdentityFromPreviewState, sameBindingIdentity, sameLocalSectionPlane,
  type SectionContourPhase, type SectionContourState,
} from '../../lib/section';
import type { AnnotationItem, AnnotationSnapshot } from '../annotation-layer';
import { frameIdentity, sameFrame, type FrameViewport, type PresentedFrame } from '../presented-frame';
import { deriveWorldSectionPlane, type SectionClipState } from '../section-clip';
import { isPresentedSectionExportEligible, type PresentedSectionContourState } from '../section-contour-layer';

/** Read all live values synchronously, once at the click and again at submission before reading pixels. */
export type GateInput = {
  readonly gate: InspectionGate;
  readonly frame: PresentedFrame | null;
  readonly viewport: FrameViewport;
  readonly cleanup: ReturnType<MeasurementCleanup['read']>;
  readonly dragging: boolean;
  readonly clip: SectionClipState | null;
  readonly section: SectionContourState | null;
  readonly presented: PresentedSectionContourState | null;
  readonly annotations: AnnotationSnapshot;
  readonly items: readonly AnnotationItem[];
};

const sameNumbers = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((value, i) => Number.isFinite(value) && value === b[i]);

function sameViewport(a: FrameViewport, b: FrameViewport): boolean {
  return sameNumbers(a.originCss, b.originCss) && sameNumbers(a.drawingBuffer, b.drawingBuffer)
    && a.drawingBuffer.every(n => Number.isSafeInteger(n) && n > 0)
    && sameNumbers([a.widthCss, a.heightCss, a.pixelRatio], [b.widthCss, b.heightCss, b.pixelRatio])
    && a.widthCss > 0 && a.heightCss > 0 && a.pixelRatio > 0;
}

function checkBinding(frame: PresentedFrame, gate: InspectionGate) {
  const binding = frame.binding;
  if (!gate.allowed || !binding?.bindingId || binding.bindingStatus !== 'ready') {
    throw new Error(t('Wait for the connection and model to be ready, then retry.'));
  }
  const { state } = gate;
  const session = binding.session;
  // E-05 also returns null before its player binds to a newly published scene.
  const framePlanRevision = frame.explode?.planRevision ?? null;
  if (state.publishStatus !== 'complete' || state.bindingStatus !== 'ready' || state.bindingId !== binding.bindingId
    || state.serverInstanceId !== session.serverInstanceId || state.workspaceId !== session.workspaceId
    || state.notebookKey !== session.notebookKey || state.activationEpoch !== session.activationEpoch
    || state.kernelEpoch !== session.kernelEpoch || state.modelPublishId !== session.modelPublishId
    || framePlanRevision !== state.planRevision) {
    throw new Error(t('The model binding or explode plan changed. Wait for the view to update, then retry.'));
  }
  return state;
}

const sectionReason: Partial<Record<SectionContourPhase, () => string>> = {
  idle: () => t('The section is not ready. Retry when contours are ready.'),
  dragging: () => t('The section plane is being dragged. Retry when contours are ready.'),
  debouncing: () => t('A section adjustment is pending. Retry when contours are ready.'),
  pending: () => t('Section contours are being computed. Retry when contours are ready.'),
  precision_unmet: () => t('Section precision was not reached. Retry when contours are ready.'),
  budget_exceeded: () => t('The section sampling budget was exceeded. Retry when contours are ready.'),
  contact_only: () => t('The section plane touches only a point. Retry when contours are ready.'),
  filtered_empty: () => t('Filtering removed all contours. Retry when contours are ready.'),
  incomplete: () => t('The section contours are incomplete. Retry when contours are ready.'),
  query_error: () => t('The section query failed. Retry when contours are ready.'),
  solve_failed: () => t('The section intersection failed. Retry when contours are ready.'),
  protocol_error: () => t('The section response was invalid. Retry when contours are ready.'),
};

function checkSection({ section, presented, clip, dragging }: GateInput, frame: PresentedFrame) {
  if (dragging) throw new Error(t('Release the section plane and wait for its contours, then retry.'));
  const reason = section && sectionReason[section.phase];
  if (reason) throw new Error(reason());
  // A reply can be newer than the most recent draw, even after cancelling a drag back to the same plane.
  if (!section || !presented || !isPresentedSectionExportEligible(presented, frame)
    || section.active !== !!clip || presented.active !== !!clip || section.phase !== presented.phase
    || section.state_version !== presented.state_version || section.plane_revision !== presented.plane_revision
    || section.request_id !== presented.request_id || section.section_session_id !== presented.section_session_id
    || section.reused_from_plane_revision !== presented.reused_from_plane_revision
    || section.section_status !== presented.section_status || section.contours.length !== presented.contour_count) {
    throw new Error(t('The current section is not visible yet or its contours are stale. Please retry.'));
  }
  if (!clip) return;
  const target = frame.poses.get(clip.nodeId);
  if (!target || clip.poseRevision > frame.poseRevision || section.source !== 'formal'
    || !section.section_session_id || section.request_id === null || section.error_code !== null
    || section.target?.nodeId !== clip.nodeId || presented.nodeId !== clip.nodeId
    || section.target.occurrence_key !== presented.occurrence_key
    || section.raw_edge_count !== presented.raw_edge_count || section.raw_vertex_count !== presented.raw_vertex_count
    || (section.phase === 'ready' ? !section.contours.length : section.contours.length !== 0)
    || !sameLocalSectionPlane(section.plane, { origin_mm: clip.localOriginMm, normal: clip.localNormal }, 1e-12)) {
    throw new Error(t('The target, plane or contours no longer match the model. Please retry.'));
  }
  // Moving a different part can advance the scene's pose revision without moving this plane.
  const expected = deriveWorldSectionPlane(clip.localOriginMm, clip.localNormal,
    new Matrix4().fromArray(frame.root), new Matrix4().fromArray(target.display));
  if (!(expected.normal.distanceTo(clip.planeWorld.normal) <= 1e-12
    && Math.abs(expected.constant - clip.planeWorld.constant) <= 1e-12)) {
    throw new Error(t('The section plane does not match the exploded pose. Please retry.'));
  }
}

function annotationsMatch({ annotations: snapshot, items, clip }: GateInput, frame: PresentedFrame): boolean {
  // IA-04 publishes no frame while the committed list is empty.
  if (!items.length) return !snapshot.visible.length && !snapshot.hidden.length;
  if (!snapshot.frame || !sameFrame(snapshot.frame, frameIdentity(frame))
    || !snapshot.viewport || !sameViewport(snapshot.viewport, frame.viewport)
    || snapshot.section?.nodeId !== clip?.nodeId || snapshot.section?.revision !== clip?.revision
    || snapshot.section?.poseRevision !== clip?.poseRevision) return false;

  // A non-empty edit requests a redraw but leaves the previous snapshot readable until submission.
  const pending = new Map(items.map(item => [item.id, item]));
  if (pending.size !== items.length) return false;
  for (const note of snapshot.visible) {
    const item = pending.get(note.id);
    if (!item || item.text !== note.text || item.occurrenceKey !== note.occurrenceKey || !frame.poses.has(note.nodeId)
      || item.entityId !== note.entityId || item.topologyToken !== note.topologyToken
      || !sameNumbers(item.localCadPointMm, note.localCadPointMm)
      || !sameNumbers(item.label_offset_local_mm, note.label_offset_local_mm)) return false;
    pending.delete(note.id);
  }
  for (const note of snapshot.hidden) {
    if (note.reason === 'unavailable' || !pending.delete(note.id)) return false;
  }
  return pending.size === 0;
}

/** Measurement takes precedence even during a record operation or while waiting for a restored frame. */
export function checkManualRequest(status: GateInput['cleanup']['status'], recordBusy: boolean) {
  if (status === 'active') throw new Error(t('Exit measurement first, then export the PNG again.'));
  if (recordBusy) throw new Error(t('Wait for the inspection record operation to finish, then export again.'));
}

/** Pure admission only. A rejected click neither requests a redraw nor queues a download. */
export function checkFrame(input: GateInput): void {
  const { frame, cleanup, gate, section } = input;
  checkManualRequest(cleanup.status, false);
  if (!frame) throw new Error(t('The viewport has not been drawn yet. Please retry.'));
  // M-04 stamps the first clean frame C once. A later frame P is valid too, including after a model reload.
  if (cleanup.status !== 'never' && (cleanup.status !== 'clean' || !cleanup.frame
    || cleanup.frame.viewportGeneration !== frame.viewportGeneration || cleanup.frame.frameId > frame.frameId
    || (cleanup.frame.frameId === frame.frameId && !sameFrame(cleanup.frame, frameIdentity(frame))))) {
    throw new Error(t('Measurement marks are still being cleared. Please retry manually.'));
  }
  const state = checkBinding(frame, gate);
  if (!sameViewport(frame.viewport, input.viewport)) throw new Error(t('The viewport moved or changed size. Please retry.'));
  checkSection(input, frame);
  if (section?.active && !sameBindingIdentity(section.binding, bindingIdentityFromPreviewState(state))) {
    throw new Error(t('The contours belong to an older model binding. Please retry.'));
  }
  if (!annotationsMatch(input, frame)) throw new Error(t('Annotations have not been drawn in this viewport yet. Please retry.'));
  // Only IA-04 visibility decisions may omit a note. An unresolved binding would silently lose content.
  for (const { reason } of input.annotations.hidden) {
    if (reason !== 'clipped' && reason !== 'occluded' && reason !== 'behind-camera') {
      throw new Error(t('Some annotations cannot be matched to this model. Check the model and annotations, then retry.'));
    }
  }
}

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
    throw new Error('当前模型尚未就绪，请在连接恢复且模型加载完成后重试。');
  }
  const { state } = gate;
  const session = binding.session;
  if (state.publishStatus !== 'complete' || state.bindingStatus !== 'ready' || state.bindingId !== binding.bindingId
    || state.serverInstanceId !== session.serverInstanceId || state.workspaceId !== session.workspaceId
    || state.notebookKey !== session.notebookKey || state.activationEpoch !== session.activationEpoch
    || state.kernelEpoch !== session.kernelEpoch || state.modelPublishId !== session.modelPublishId
    || (frame.explode && frame.explode.planRevision !== state.planRevision)) {
    throw new Error('模型绑定或拆解方案已变化，请在视口更新后重试。');
  }
  return state;
}

const sectionReason: Partial<Record<SectionContourPhase, string>> = {
  idle: '剖切尚未就绪',
  dragging: '正在拖动剖切面',
  debouncing: '剖切面调整尚未提交',
  pending: '正在计算剖切轮廓',
  precision_unmet: '剖切精度未达到要求',
  budget_exceeded: '剖切采样超出预算',
  contact_only: '剖切面仅与模型点接触',
  filtered_empty: '剖切轮廓经过滤后为空',
  incomplete: '剖切轮廓不完整',
  query_error: '剖切查询失败',
  solve_failed: '剖切求交失败',
  protocol_error: '剖切响应无效',
};

function checkSection({ section, presented, clip, dragging }: GateInput, frame: PresentedFrame) {
  if (dragging) throw new Error('正在拖动剖切面，请松开并等待轮廓就绪后重试。');
  const reason = section && sectionReason[section.phase];
  if (reason) throw new Error(reason + '，请在轮廓就绪后重试。');
  // A reply can be newer than the most recent draw, even after cancelling a drag back to the same plane.
  if (!section || !presented || !isPresentedSectionExportEligible(presented, frame)
    || section.active !== !!clip || presented.active !== !!clip || section.phase !== presented.phase
    || section.state_version !== presented.state_version || section.plane_revision !== presented.plane_revision
    || section.request_id !== presented.request_id || section.section_session_id !== presented.section_session_id
    || section.reused_from_plane_revision !== presented.reused_from_plane_revision
    || section.section_status !== presented.section_status || section.contours.length !== presented.contour_count) {
    throw new Error('当前剖切状态尚未呈现或轮廓已过期，请稍后重试。');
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
    throw new Error('剖切目标、切面或轮廓与当前模型不匹配，请重试。');
  }
  // Moving a different part can advance the scene's pose revision without moving this plane.
  const expected = deriveWorldSectionPlane(clip.localOriginMm, clip.localNormal,
    new Matrix4().fromArray(frame.root), new Matrix4().fromArray(target.display));
  if (!(expected.normal.distanceTo(clip.planeWorld.normal) <= 1e-12
    && Math.abs(expected.constant - clip.planeWorld.constant) <= 1e-12)) {
    throw new Error('实际剖切面与当前拆解姿态不匹配，请重试。');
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

/** Pure admission only. A rejected click neither requests a redraw nor queues a download. */
export function checkFrame(input: GateInput): void {
  const { frame, cleanup, gate, section } = input;
  if (cleanup.status === 'active') throw new Error('请先退出测量，再手动导出 PNG。');
  if (!frame) throw new Error('视口尚未呈现，请稍后重试。');
  // M-04 stamps the first clean frame C once. A later frame P is valid too, including after a model reload.
  if (cleanup.status !== 'never' && (cleanup.status !== 'clean' || !cleanup.frame
    || cleanup.frame.viewportGeneration !== frame.viewportGeneration || cleanup.frame.frameId > frame.frameId
    || (cleanup.frame.frameId === frame.frameId && !sameFrame(cleanup.frame, frameIdentity(frame))))) {
    throw new Error('测量标记尚未清理完成，请稍后手动重试。');
  }
  const state = checkBinding(frame, gate);
  if (!sameViewport(frame.viewport, input.viewport)) throw new Error('视口位置或尺寸已变化，请稍后重试。');
  checkSection(input, frame);
  if (section?.active && !sameBindingIdentity(section.binding, bindingIdentityFromPreviewState(state))) {
    throw new Error('剖切轮廓的模型绑定已过期，请重试。');
  }
  if (!annotationsMatch(input, frame)) throw new Error('批注尚未在当前视口呈现，请稍后重试。');
}

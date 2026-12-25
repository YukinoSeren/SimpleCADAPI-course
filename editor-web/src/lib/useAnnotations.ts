/** The annotation tool slot (IA-04): editable notes on the model, anchored to an instance and a part-local CAD point.
 *
 * The tool owns the annotation click callback, the text input state, the per-notebook annotation lists and their
 * binding/version status.  Tool ownership goes through M-04's `InspectionSwitch.activateAnnotation({ onHit, onExit,
 * editing })`; the hook never writes `SceneView.setInspectionTool` itself and never registers a window listener.
 * `onExit` clears every temporary state and keeps the committed notes; `editing()` is true while a draft or edit
 * input is open so Esc stays with the text field; `tools` performs measurement/annotation switching and Esc. */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";

import { t } from "@/i18n";
import type { InspectionHit } from "./inspection-contracts";
import type { PreviewStateStore } from "./preview-state";
import type { InspectionSwitch } from "./inspection-switch";
import type { PresentedFrame } from "@/scene/presented-frame";
import {
  createAnnotationItem,
  hitStillCurrent,
  isPointInViewport,
  resolveAnnotationBinding,
  withAnnotationText,
  type AnnotationItem,
} from "@/scene/annotation-layer";
import type { SceneView } from "@/scene/scene-view";

/** A new note awaiting its text.  `frame` is the frame the click saw: the label offset is computed from that frame,
 * so moving the camera before saving does not change where the label sits relative to the part. */
export type AnnotationDraft = {
  readonly hit: InspectionHit;
  readonly text: string;
  readonly frame: PresentedFrame | null;
};
export type AnnotationEditing = { readonly id: string; readonly text: string };
export type AnnotationModelStatus = 'model-changed' | 'unverified';

/** The annotation tool's `editing()` callback: only real textarea focus keeps Esc with the input; a draft/edit
 * record whose textarea lost focus (e.g. Tab to Save) no longer blocks the shared Esc/tool exit. */
export function isAnnotationInputFocused(
  input: HTMLTextAreaElement | null,
  doc: Document | null = typeof document === 'undefined' ? null : document,
): boolean {
  return input !== null && doc !== null && doc.activeElement === input;
}

/** Whether a new model click must not replace an open annotation input carrying unsubmitted work.  A non-empty draft
 * (even after it lost focus, e.g. Tab to Save or a canvas click) and any open edit form are preserved; an empty fresh
 * draft may still move to the clicked surface. */
export function hasUnsavedAnnotationInput(
  draft: AnnotationDraft | null,
  editing: AnnotationEditing | null,
): boolean {
  return (draft !== null && draft.text.length > 0) || editing !== null;
}

export function useAnnotations(
  viewRef: RefObject<SceneView | null>,
  previewState: PreviewStateStore,
  scopeKey: string,
  sceneVersion: number,
  tools: InspectionSwitch,
) {
  const [annotations, setAnnotations] = useState<readonly AnnotationItem[]>([]);
  const [release, setRelease] = useState<(() => void) | null>(null);
  const active = release !== null;
  const [draft, setDraft] = useState<AnnotationDraft | null>(null);
  const [editing, setEditing] = useState<AnnotationEditing | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const idCounter = useRef(0);

  const annotationsRef = useRef(annotations);
  const draftRef = useRef(draft);
  const editingRef = useRef(editing);
  const releaseRef = useRef<(() => void) | null>(null);
  useEffect(() => { annotationsRef.current = annotations; }, [annotations]);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useEffect(() => { editingRef.current = editing; }, [editing]);
  useEffect(() => { releaseRef.current = release; }, [release]);

  // Push the list into the viewport layer whenever it changes (or the viewport remounts).
  useEffect(() => {
    viewRef.current?.setAnnotations(annotations);
  }, [annotations, sceneVersion, viewRef]);

  // One annotation list per notebook/workspace: switching notebooks isolates (and later restores) the lists.
  const scopes = useRef(new Map<string, readonly AnnotationItem[]>());
  const scopeRef = useRef(scopeKey);
  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopes.current.set(scopeRef.current, annotationsRef.current);
    scopeRef.current = scopeKey;
    releaseRef.current?.();
    releaseRef.current = null;
    setRelease(null);
    setAnnotations(scopes.current.get(scopeKey) ?? []);
    setDraft(null);
    setEditing(null);
    setHint(null);
  }, [scopeKey]);

  const focusKey = draft !== null ? "draft" : editing !== null ? `edit:${editing.id}` : "";
  useEffect(() => {
    if (focusKey) inputRef.current?.focus();
  }, [focusKey]);

  const exitAnnotation = useCallback((): boolean => {
    const wasActive = releaseRef.current !== null || draftRef.current !== null || editingRef.current !== null;
    releaseRef.current = null;
    setRelease(null);
    setDraft(null);
    setEditing(null);
    setHint(null);
    return wasActive;
  }, []);

  const onHit = useCallback((hit: InspectionHit) => {
    if (hasUnsavedAnnotationInput(draftRef.current, editingRef.current)) return;
    setHint(null);
    setEditing(null);
    setDraft({ hit, text: "", frame: viewRef.current?.engine.presentedFrame ?? null });
  }, [viewRef]);

  const start = useCallback(() => {
    if (!viewRef.current) return;
    setDraft(null);
    setEditing(null);
    setHint(null);
    const stop = tools.activateAnnotation({
      onHit,
      onExit: () => { exitAnnotation(); },
      editing: () => isAnnotationInputFocused(inputRef.current),
    });
    if (tools.active === "annotation") {
      releaseRef.current = stop;
      setRelease(() => stop);
    }
  }, [exitAnnotation, onHit, tools, viewRef]);

  const setDraftText = useCallback((text: string) => {
    setDraft((current) => (current ? { ...current, text } : current));
  }, []);

  const setEditText = useCallback((text: string) => {
    setEditing((current) => (current ? { ...current, text } : current));
  }, []);

  const submitDraft = useCallback(() => {
    const current = draftRef.current;
    const view = viewRef.current;
    if (!current || !view) return;
    if (!hitStillCurrent(current.hit, {
      isHitCurrent: (hit) => view.isHitCurrent(hit),
      currentBindingId: view.engine.currentBindingId,
    })) {
      setDraft(null);
      setHint(t("Click a model surface to add an annotation."));
      return;
    }
    const item = createAnnotationItem(
      current.hit,
      `note-${++idCounter.current}`,
      current.text,
      current.frame,
    );
    if (!item) {
      setHint(t("Annotation text is required."));
      return;
    }
    setAnnotations((list) => [...list, item]);
    setDraft(null);
    setHint(null);
  }, [viewRef]);

  const cancelDraft = useCallback(() => {
    setDraft(null);
    setHint(null);
  }, []);

  const edit = useCallback((id: string) => {
    const item = annotationsRef.current.find((entry) => entry.id === id);
    if (!item) return;
    setDraft(null);
    setHint(null);
    setEditing({ id, text: item.text });
  }, []);

  const submitEdit = useCallback(() => {
    const current = editingRef.current;
    if (!current) return;
    const item = annotationsRef.current.find((entry) => entry.id === current.id);
    if (!item) {
      setEditing(null);
      return;
    }
    const view = viewRef.current;
    const frame = view?.engine.presentedFrame ?? null;
    const snapshot = view?.annotationSnapshot();
    const visible = snapshot?.visible.find((entry) => entry.id === item.id);
    const anchorVisible = visible !== undefined && snapshot?.viewport !== null && snapshot?.viewport !== undefined
      && isPointInViewport(visible.anchorClientCss, snapshot.viewport);
    const updated = withAnnotationText(item, current.text, frame, anchorVisible);
    if (!updated) {
      setHint(t("Annotation text is required."));
      return;
    }
    setAnnotations((list) => list.map((entry) => (entry.id === updated.id ? updated : entry)));
    setEditing(null);
    setHint(null);
  }, [viewRef]);

  const cancelEdit = useCallback(() => {
    setEditing(null);
    setHint(null);
  }, []);

  const remove = useCallback((id: string) => {
    setAnnotations((list) => list.filter((entry) => entry.id !== id));
    if (editingRef.current?.id === id) setEditing(null);
  }, []);

  /** The latest committed list (for the save transaction and transactional restore). */
  const snapshot = useCallback((): readonly AnnotationItem[] => annotationsRef.current, []);

  /** IA-05: replace the whole list with a validated record's annotations in one commit (never appends duplicates). */
  const replaceAll = useCallback((items: readonly AnnotationItem[]) => {
    const next = Object.freeze(items.map((item) => Object.freeze({ ...item })));
    annotationsRef.current = next;
    scopes.current.set(scopeRef.current, next);
    setAnnotations(next);
    viewRef.current?.setAnnotations(next);
    for (const item of next) {
      const match = /^note-(\d+)$/.exec(item.id);
      if (match) idCounter.current = Math.max(idCounter.current, Number(match[1]));
    }
    draftRef.current = null;
    editingRef.current = null;
    setDraft(null);
    setEditing(null);
    setHint(null);
  }, [viewRef]);

  // Model identity for the panel: the same shared binding rule as the overlay decides whether an old note is restored
  // after a rebinding (gate open, unique occurrence, equal definitionBindingKeys) or marked on its card.  The binding
  // id and gate change only with publish attempts, not with frames or camera moves.
  const subscribeState = useCallback((listener: () => void) => previewState.subscribe(listener), [previewState]);
  const bindingId = useSyncExternalStore(subscribeState, () => previewState.state?.bindingId ?? null);
  const gateAllowed = useSyncExternalStore(subscribeState, () => {
    const gate = previewState.gate();
    const current = previewState.state?.bindingId ?? null;
    return gate.allowed && current !== null && gate.state.bindingId === current;
  });
  // A model reload or rebinding makes an open draft's hit stale: discard the old hit/draft.
  useEffect(() => {
    const current = draftRef.current;
    const view = viewRef.current;
    if (!current || !view) return;
    if (!hitStillCurrent(current.hit, {
      isHitCurrent: (hit) => view.isHitCurrent(hit),
      currentBindingId: view.engine.currentBindingId,
    })) {
      setDraft(null);
      setHint(t("Click a model surface to add an annotation."));
    }
  }, [bindingId, gateAllowed, sceneVersion, viewRef]);

  const [statuses, setStatuses] = useState<ReadonlyMap<string, AnnotationModelStatus>>(() => new Map());
  useEffect(() => {
    const view = viewRef.current;
    const next = new Map<string, AnnotationModelStatus>();
    for (const item of annotations) {
      if (item.bindingId === undefined || item.bindingId === bindingId) continue;
      const resolution = resolveAnnotationBinding(item, {
        bindingId,
        gateAllowed,
        revision: null,
        nodeOccurrence: (nodeId) => view?.engine.nodeOccurrence(nodeId) ?? null,
        ...(view ? { nodeIdForOccurrence: (occurrenceKey: string) => view.nodeIdForOccurrence(occurrenceKey) } : {}),
      });
      if (resolution.status === 'model-changed' || resolution.status === 'unverified') next.set(item.id, resolution.status);
    }
    setStatuses(next);
  }, [annotations, bindingId, gateAllowed, sceneVersion, viewRef]);

  // A pending → ready binding or a gate change is external state: render one frame so the layer re-evaluates the
  // restored notes under the new gate/frame binding (and hides them again if the gate closes).
  useEffect(() => {
    if (annotationsRef.current.length > 0) viewRef.current?.rebuildAnnotations();
  }, [bindingId, gateAllowed, sceneVersion, viewRef]);

  return {
    annotations,
    statuses,
    active,
    draft,
    editing,
    hint,
    inputRef,
    start,
    stop: release,
    setDraftText,
    submitDraft,
    cancelDraft,
    edit,
    setEditText,
    submitEdit,
    cancelEdit,
    remove,
    exitAnnotation,
    snapshot,
    replaceAll,
  };
}

/** The annotation tool slot (IA-04): editable notes on the model, anchored to an instance and a part-local CAD point.
 *
 * The tool owns the annotation click callback, the text input state, the per-notebook annotation lists and their
 * binding/version status.  It registers its receiver through `SceneView.setInspectionTool` (M-03's single slot) and
 * never registers a window listener; editing keys (Esc included) are consumed by the text input itself, so modelling
 * and section shortcuts do not fire while typing.  When M-04's shared tool activation lands, the hook's callbacks map
 * onto `tools.activateAnnotation({ onHit, onExit, editing })`: `onExit` is `exitAnnotation()` (clears every temporary
 * tool state, keeps the committed annotations), and the direct tool registration below is replaced by the dispatcher. */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";

import { t } from "@/i18n";
import type { InspectionHit } from "./inspection-contracts";
import type { PreviewStateStore } from "./preview-state";
import type { PresentedFrame } from "@/scene/presented-frame";
import {
  createAnnotationItem,
  hitStillCurrent,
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

export function useAnnotations(
  viewRef: RefObject<SceneView | null>,
  previewState: PreviewStateStore,
  scopeKey: string,
  sceneVersion: number,
  blocked: boolean,
) {
  const [annotations, setAnnotations] = useState<readonly AnnotationItem[]>([]);
  const [active, setActive] = useState(false);
  const [draft, setDraft] = useState<AnnotationDraft | null>(null);
  const [editing, setEditing] = useState<AnnotationEditing | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const idCounter = useRef(0);

  const annotationsRef = useRef(annotations);
  const draftRef = useRef(draft);
  const editingRef = useRef(editing);
  const activeRef = useRef(active);
  useEffect(() => { annotationsRef.current = annotations; }, [annotations]);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useEffect(() => { editingRef.current = editing; }, [editing]);
  useEffect(() => { activeRef.current = active; }, [active]);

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
    setAnnotations(scopes.current.get(scopeKey) ?? []);
    setActive(false);
    setDraft(null);
    setEditing(null);
    setHint(null);
  }, [scopeKey]);

  // Another tool took the viewport: leave the annotation tool (annotations stay visible and editable).
  useEffect(() => {
    if (active && blocked) {
      setActive(false);
      setDraft(null);
      setEditing(null);
      setHint(null);
    }
  }, [active, blocked]);

  // The annotation tool's click receiver: every hit goes to this tool once; a blank click keeps the pick prompt and
  // never reaches the normal selection or measurement.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !active || blocked) return;
    const handler = (event: PointerEvent) => {
      const hit = view.pickInspectionHit(event);
      if (!hit) {
        setHint(t("Click a model surface to add an annotation."));
        return;
      }
      setHint(null);
      setEditing(null);
      setDraft({ hit, text: "", frame: view.engine.presentedFrame });
    };
    view.setInspectionTool(handler);
    return () => { view.setInspectionTool(null); };
  }, [active, blocked, viewRef, sceneVersion]);

  const focusKey = draft !== null ? "draft" : editing !== null ? `edit:${editing.id}` : "";
  useEffect(() => {
    if (focusKey) inputRef.current?.focus();
  }, [focusKey]);

  const start = useCallback(() => {
    setDraft(null);
    setEditing(null);
    setHint(null);
    setActive(true);
  }, []);

  const stop = useCallback(() => {
    setActive(false);
    setDraft(null);
    setEditing(null);
    setHint(null);
  }, []);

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
    const updated = withAnnotationText(item, current.text, viewRef.current?.engine.presentedFrame ?? null);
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

  /** Full tool exit for a shared Esc dispatcher (M-04's `onExit`): clears every temporary state, keeps the notes. */
  const exitAnnotation = useCallback((): boolean => {
    const wasActive = activeRef.current || draftRef.current !== null || editingRef.current !== null;
    setActive(false);
    setDraft(null);
    setEditing(null);
    setHint(null);
    return wasActive;
  }, []);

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
    stop,
    setDraftText,
    submitDraft,
    cancelDraft,
    edit,
    setEditText,
    submitEdit,
    cancelEdit,
    remove,
    exitAnnotation,
  };
}

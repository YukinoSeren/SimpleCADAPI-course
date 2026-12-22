/** The annotation tool slot (IA-04): editable notes on the model, anchored to an instance and a part-local CAD point.
 *
 * The tool owns only the annotation click callback, the text input state and the annotation list.  It registers its
 * receiver through `SceneView.setInspectionTool` (M-03's single slot) and never registers a window listener; editing
 * keys (Esc included) are consumed by the text input itself, so modelling and section shortcuts do not fire while
 * typing.  M-04's shared Esc dispatcher can call `cancelAnnotation()` when it lands. */

import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

import { t } from "@/i18n";
import type { InspectionHit } from "./inspection-contracts";
import {
  createAnnotationItem,
  EMPTY_ANNOTATION_SNAPSHOT,
  hitStillCurrent,
  withAnnotationText,
  type AnnotationItem,
  type AnnotationSnapshot,
} from "@/scene/annotation-layer";
import type { SceneView } from "@/scene/scene-view";

export type AnnotationDraft = { readonly hit: InspectionHit; readonly text: string };
export type AnnotationEditing = { readonly id: string; readonly text: string };

export function useAnnotations(
  viewRef: RefObject<SceneView | null>,
  sceneVersion: number,
  blocked: boolean,
) {
  const [annotations, setAnnotations] = useState<readonly AnnotationItem[]>([]);
  const [snapshot, setSnapshot] = useState<AnnotationSnapshot>(EMPTY_ANNOTATION_SNAPSHOT);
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

  // Follow the layer's same-frame snapshot.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const layer = view.annotations;
    const sync = () => setSnapshot(layer.snapshot());
    const unsubscribe = layer.subscribe(sync);
    view.setAnnotations(annotationsRef.current);
    sync();
    return unsubscribe;
  }, [viewRef, sceneVersion]);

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
      setDraft({ hit, text: "" });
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
      view.engine.presentedFrame,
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
    const updated = withAnnotationText(item, current.text);
    if (!updated) {
      setHint(t("Annotation text is required."));
      return;
    }
    setAnnotations((list) => list.map((entry) => (entry.id === updated.id ? updated : entry)));
    setEditing(null);
    setHint(null);
  }, []);

  const cancelEdit = useCallback(() => {
    setEditing(null);
    setHint(null);
  }, []);

  const remove = useCallback((id: string) => {
    setAnnotations((list) => list.filter((entry) => entry.id !== id));
    if (editingRef.current?.id === id) setEditing(null);
  }, []);

  /** Esc from a shared dispatcher (M-04): cancel the text edit/draft first, then leave the tool. */
  const cancelAnnotation = useCallback((): boolean => {
    if (draftRef.current !== null) {
      setDraft(null);
      setHint(null);
      return true;
    }
    if (editingRef.current !== null) {
      setEditing(null);
      setHint(null);
      return true;
    }
    if (activeRef.current) {
      stop();
      return true;
    }
    return false;
  }, [stop]);

  return {
    annotations,
    snapshot,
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
    cancelAnnotation,
  };
}

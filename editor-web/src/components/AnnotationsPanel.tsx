import type { KeyboardEvent, Ref } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { t } from "@/i18n";
import type { AnnotationItem } from "@/scene/annotation-layer";
import type { AnnotationDraft, AnnotationEditing, AnnotationModelStatus } from "@/lib/useAnnotations";

type Props = {
  annotations: readonly AnnotationItem[];
  active: boolean;
  draft: AnnotationDraft | null;
  editing: AnnotationEditing | null;
  hint: string | null;
  inputRef: Ref<HTMLTextAreaElement>;
  onChangeDraft: (text: string) => void;
  onSubmitDraft: () => void;
  onCancelDraft: () => void;
  onChangeEdit: (text: string) => void;
  onSubmitEdit: () => void;
  onCancelEdit: () => void;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  onStop: () => void;
  statuses?: ReadonlyMap<string, AnnotationModelStatus>;
};

/** Editing keys stay with the text field; Esc cancels the edit instead of reaching a tool or section shortcut. */
function inputKeys(event: KeyboardEvent<HTMLTextAreaElement>, cancel: () => void): void {
  event.stopPropagation();
  if (event.key === "Escape") {
    event.preventDefault();
    cancel();
  }
}

/** The annotation tool's panel: the list of notes, the text input for a new draft or an edit, and the pick prompt. */
export function AnnotationsPanel({
  annotations, active, draft, editing, hint, inputRef,
  onChangeDraft, onSubmitDraft, onCancelDraft, onChangeEdit, onSubmitEdit, onCancelEdit,
  onEdit, onDelete, onStop, statuses,
}: Props) {
  if (!active && annotations.length === 0 && draft === null && editing === null && hint === null) return null;
  const prompt = t("Click a model surface to add an annotation.");
  return (
    <section aria-label={t("Annotations")} className="mt-1 grid w-64 gap-2 rounded-md border bg-background p-2 text-sm shadow-sm">
      {active && draft === null && editing === null && hint !== prompt && (
        <p className="text-xs text-muted-foreground">{prompt}</p>
      )}
      {hint && <p role="status" className="text-xs text-muted-foreground">{hint}</p>}
      {draft && (
        <form className="grid gap-1" onSubmit={(event) => { event.preventDefault(); onSubmitDraft(); }}>
          <label className="text-xs font-semibold" htmlFor="annotation-draft-text">{t("New annotation")}</label>
          <Textarea
            id="annotation-draft-text"
            ref={inputRef}
            aria-label={t("Annotation text")}
            value={draft.text}
            rows={2}
            onChange={(event) => onChangeDraft(event.target.value)}
            onKeyDown={(event) => inputKeys(event, onCancelDraft)}
          />
          <div className="flex gap-1">
            <Button size="sm" type="submit">{t("Save")}</Button>
            <Button size="sm" type="button" variant="ghost" onClick={onCancelDraft}>{t("Cancel")}</Button>
          </div>
        </form>
      )}
      {editing && (
        <form className="grid gap-1" onSubmit={(event) => { event.preventDefault(); onSubmitEdit(); }}>
          <label className="text-xs font-semibold" htmlFor="annotation-edit-text">{t("Edit annotation")}</label>
          <Textarea
            id="annotation-edit-text"
            ref={inputRef}
            aria-label={t("Annotation text")}
            value={editing.text}
            rows={2}
            onChange={(event) => onChangeEdit(event.target.value)}
            onKeyDown={(event) => inputKeys(event, onCancelEdit)}
          />
          <div className="flex gap-1">
            <Button size="sm" type="submit">{t("Save")}</Button>
            <Button size="sm" type="button" variant="ghost" onClick={onCancelEdit}>{t("Cancel")}</Button>
          </div>
        </form>
      )}
      {annotations.length > 0 && (
        <ul aria-label={t("Annotation list")} className="grid max-h-40 gap-1 overflow-auto">
          {annotations.map((item) => {
            const status = statuses?.get(item.id);
            return (
            <li key={item.id} className="flex items-start gap-1">
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs" style={{ tabSize: 4 }}>
                {item.text}
                {status && (
                  <span data-annotation-status={status} className="ml-1 text-[10px] text-muted-foreground">
                    {status === "model-changed" ? t("Model changed") : t("Pending model check")}
                  </span>
                )}
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("Edit annotation")}
                title={t("Edit annotation")}
                onClick={() => onEdit(item.id)}
              >
                {t("Edit")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t("Delete annotation")}
                title={t("Delete annotation")}
                onClick={() => onDelete(item.id)}
              >
                {t("Delete")}
              </Button>
            </li>
            );
          })}
        </ul>
      )}
      {active && (
        <Button size="sm" variant="outline" onClick={onStop}>{t("Exit annotating")}</Button>
      )}
    </section>
  );
}

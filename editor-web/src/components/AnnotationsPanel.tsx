import { useRef, useState, type KeyboardEvent, type Ref } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { t } from "@/i18n";
import type { AnnotationItem } from "@/scene/annotation-layer";
import type { AnnotationDraft, AnnotationEditing, AnnotationModelStatus } from "@/lib/useAnnotations";

export type RecordMessage = { readonly kind: "info" | "error" | "success"; readonly text: string };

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
  /** IA-05 inspection record controls (present in the default source-mode editor). */
  onSaveRecord?: () => void;
  onImportRecord?: (file: File) => void;
  recordBusy?: boolean;
  recordMessage?: RecordMessage | null;
  onExportPng?: () => Promise<void>;
};

/** Editing keys stay with the text field; Esc cancels the edit instead of reaching a tool or section shortcut. */
function inputKeys(event: KeyboardEvent<HTMLTextAreaElement>, cancel: () => void): void {
  event.stopPropagation();
  if (event.key === "Escape") {
    event.preventDefault();
    cancel();
  }
}

function CoursePngControl({ onExportPng }: { onExportPng: () => Promise<void> }) {
  const [message, setMessage] = useState<{ revision: number; text: string; role: "status" | "alert" } | null>(null);

  function announce(text: string, role: "status" | "alert" = "status") {
    // A repeated error is a new announcement, even when its text has not changed.
    setMessage((previous) => ({ revision: (previous?.revision ?? 0) + 1, text, role }));
  }

  async function exportPng() {
    announce(t("Exporting PNG…"));
    try {
      await onExportPng();
      announce(t("PNG exported."));
    } catch (error) {
      announce(error instanceof Error && error.message.trim()
        ? error.message
        : t("Could not export the PNG. Please retry."), "alert");
    }
  }

  return (
    <div className="grid min-w-0 gap-1">
      <Button id="export-course-png" type="button" size="sm" variant="outline" onClick={exportPng}>
        {t("Export PNG")}
      </Button>
      {message && (
        <p
          key={message.revision}
          data-course-png-status
          role={message.role}
          className={message.role === "alert"
            ? "whitespace-pre-wrap break-words text-xs text-destructive"
            : "whitespace-pre-wrap break-words text-xs text-muted-foreground"}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}

/** The annotation tool's panel: the list of notes, the text input for a new draft or an edit, and the pick prompt. */
export function AnnotationsPanel({
  annotations, active, draft, editing, hint, inputRef,
  onChangeDraft, onSubmitDraft, onCancelDraft, onChangeEdit, onSubmitEdit, onCancelEdit,
  onEdit, onDelete, onStop, statuses, onSaveRecord, onImportRecord, recordBusy = false, recordMessage = null, onExportPng,
}: Props) {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const hasRecordControls = onSaveRecord !== undefined && onImportRecord !== undefined;
  if (!onExportPng && !hasRecordControls && !active && annotations.length === 0 && draft === null && editing === null && hint === null && recordMessage === null) return null;
  const prompt = t("Click a model surface to add an annotation.");
  return (
    <section aria-label={t("Annotations")} className="mt-1 grid w-64 max-w-full min-w-0 gap-2 rounded-md border bg-background p-2 text-sm shadow-sm">
      {hasRecordControls && (
        <div className="grid gap-1" data-inspection-record-controls>
          <div className="flex flex-wrap gap-1">
            <Button size="sm" type="button" variant="outline" onClick={onSaveRecord} disabled={recordBusy}>
              {t("Save inspection record")}
            </Button>
            <Button size="sm" type="button" variant="outline" onClick={() => fileInput.current?.click()}>
              {t("Import inspection record")}
            </Button>
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              className="hidden"
              aria-label={t("Inspection record file")}
              data-testid="inspection-record-file"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0] ?? null;
                // Reset so choosing the same file again still fires `change` (repeated import must be possible).
                event.currentTarget.value = "";
                if (file) onImportRecord?.(file);
              }}
            />
          </div>
          {recordBusy && !recordMessage && (
            <p role="status" className="text-xs text-muted-foreground">{t("Verifying the model revision…")}</p>
          )}
          {recordMessage && (
            <p
              role={recordMessage.kind === "error" ? "alert" : "status"}
              className={
                recordMessage.kind === "error"
                  ? "whitespace-pre-wrap break-words text-xs text-destructive"
                  : "whitespace-pre-wrap break-words text-xs text-muted-foreground"
              }
            >
              {recordMessage.text}
            </p>
          )}
        </div>
      )}
      {onExportPng && <CoursePngControl onExportPng={onExportPng} />}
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

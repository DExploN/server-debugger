import { maxResultNote, type ResultPage, type ResultPreview } from "../../../contracts/results";
import { Dialog } from "../../ui/Dialog";
import { Table } from "../../ui/Table";

export function Preview({
  preview,
  columns,
  note,
  onNote,
  onBack,
  onShare,
  fallbackFocus,
  pending,
  failed,
  disabled,
}: {
  preview: ResultPreview;
  columns: ResultPage["columns"];
  note: string;
  onNote: (note: string) => void;
  onBack: () => void;
  onShare: () => void;
  fallbackFocus: () => HTMLElement | null;
  pending: boolean;
  failed: boolean;
  disabled: boolean;
}) {
  return (
    <Dialog title="Что получит агент" wide onClose={onBack} fallbackFocus={fallbackFocus}>
      <Table
        columns={preview.columnIds.map((id) => columns.find((column) => column.id === id)!)}
        rows={preview.rows.map((cells, id) => ({ id, cells }))}
      />
      {preview.truncated && <p>Выборка неполная. Будут отправлены показанные строки.</p>}
      <label className="result-note">
        Комментарий
        <textarea
          rows={2}
          maxLength={maxResultNote}
          value={note}
          onChange={(event) => onNote(event.target.value)}
        />
      </label>
      {failed && <p role="alert">Не удалось обновить предпросмотр.</p>}
      <div className="approval-actions result-preview-actions">
        <button type="button" disabled={pending} onClick={onBack}>
          Изменить выбор
        </button>
        <button
          className="primary-action"
          type="button"
          disabled={pending || failed || disabled}
          onClick={onShare}
        >
          Отправить в чат
        </button>
      </div>
    </Dialog>
  );
}

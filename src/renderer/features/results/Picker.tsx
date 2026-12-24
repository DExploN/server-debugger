import { useEffect, useRef, useState } from "react";
import {
  maxResultSearch,
  type PageQuery,
  type ResultPage,
  type ResultPreview,
} from "../../../contracts/results";
import { ide } from "../../platform/ide";
import { Table } from "../../ui/Table";
import { Preview } from "./Preview";

function toggle(set: ReadonlySet<number>, ids: number[], checked: boolean) {
  const next = new Set(set);
  for (const id of ids) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}

export function Picker({
  chatId,
  id,
  agent = false,
  disabled = false,
  shareCells = (previewId, note) => ide.shareCells(previewId, note),
}: {
  chatId: string;
  id: string;
  agent?: boolean;
  disabled?: boolean;
  shareCells?: typeof ide.shareCells | undefined;
}) {
  const [query, setQuery] = useState<PageQuery>({ search: "", offset: 0, limit: 50 });
  const [read, setRead] = useState<{ query: PageQuery; page?: ResultPage }>();
  const [selected, setSelected] = useState(new Set<number>());
  const [excluded, setExcluded] = useState(new Set<number>());
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<{
    value: ResultPreview;
    columns: ResultPage["columns"];
  }>();
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<"error" | "unknown">();
  const busy = useRef(false);
  const pendingPreview = useRef<string | undefined>(undefined);
  const mounted = useRef(false);
  const previewButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pendingPreview.current) void ide.discardPreview(pendingPreview.current).catch(() => {});
    };
  }, []);

  useEffect(() => {
    let current = true;
    void ide.readResultPage(chatId, id, agent ? { ...query, audience: "agent" } : query).then(
      (page) => {
        if (current) setRead({ query, page });
      },
      () => {
        if (current) setRead({ query });
      },
    );
    return () => {
      current = false;
    };
  }, [agent, chatId, id, query]);

  const page = read?.query === query ? read.page : undefined;
  const columns = page?.columns.filter(({ id }) => !excluded.has(id)) ?? [];

  function run(action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setStatus(undefined);
    void action()
      .catch(() => {
        if (mounted.current) setStatus("error");
      })
      .finally(() => {
        busy.current = false;
        if (mounted.current) setPending(false);
      });
  }

  function openPreview() {
    if (!page || !selected.size || !columns.length || disabled) return;
    run(async () => {
      const value = await ide.previewCells(id, {
        rowIds: [...selected].sort((left, right) => left - right),
        columnIds: columns.map(({ id }) => id),
      });
      if (!mounted.current) return ide.discardPreview(value.id);
      pendingPreview.current = value.id;
      setPreview({ value, columns });
    });
  }

  function back() {
    if (!preview) return;
    run(async () => {
      await ide.discardPreview(preview.value.id);
      pendingPreview.current = undefined;
      if (mounted.current) setPreview(undefined);
    });
  }

  function share() {
    if (!preview || disabled || busy.current || pendingPreview.current !== preview.value.id) return;
    const { id } = preview.value;
    pendingPreview.current = undefined;
    setPreview(undefined);
    setStatus(undefined);
    void shareCells(id, note).catch(() => {
      if (mounted.current) setStatus("unknown");
      void ide.discardPreview(id).catch(() => {});
    });
  }

  const hidden = selected.size - (page?.rows.filter(({ id }) => selected.has(id)).length ?? 0);
  return (
    <section
      className="result-picker"
      aria-label={agent ? "Таблица, переданная агенту" : "Выбор ячеек"}
    >
      {!agent && (
        <label>
          Поиск по таблице
          <input
            ref={searchInput}
            type="search"
            aria-label="Поиск по таблице"
            maxLength={maxResultSearch}
            value={query.search}
            onChange={(event) => setQuery({ ...query, search: event.target.value, offset: 0 })}
          />
        </label>
      )}
      {page ? (
        <>
          <Table
            columns={page.columns}
            rows={page.rows}
            {...(!agent && {
              selection: {
                rows: selected,
                excluded,
                selectRows: (ids, checked) => setSelected((rows) => toggle(rows, ids, checked)),
                selectColumns: (ids, checked) => setExcluded((set) => toggle(set, ids, !checked)),
              },
            })}
          />
          {page.truncated && <p>Таблица неполная.</p>}
          <p>Строк найдено: {page.matches}</p>
          <div className="approval-actions">
            {query.offset > 0 && (
              <button
                type="button"
                onClick={() =>
                  setQuery({ ...query, offset: Math.max(0, query.offset - query.limit) })
                }
              >
                Предыдущая страница
              </button>
            )}
            {page.rows.length > 0 && query.offset + page.rows.length < page.matches && (
              <button
                type="button"
                onClick={() => setQuery({ ...query, offset: query.offset + page.rows.length })}
              >
                Следующая страница
              </button>
            )}
          </div>
        </>
      ) : read?.query === query ? (
        <p role="alert">Результат недоступен.</p>
      ) : (
        <p role="status">Загрузка таблицы…</p>
      )}
      {!agent && (
        <>
          <p aria-live="polite">
            Выбрано строк: {selected.size}, скрыто {hidden}. Столбцов: {columns.length}.
          </p>
          <button
            ref={previewButton}
            type="button"
            disabled={!selected.size || !columns.length}
            aria-disabled={disabled || pending}
            onClick={openPreview}
          >
            Предпросмотр
          </button>
          {status === "error" && <p role="alert">Не удалось обновить предпросмотр.</p>}
          {status === "unknown" && (
            <p role="alert">Отправка не подтверждена. Проверьте историю исходного чата.</p>
          )}
        </>
      )}
      {preview && (
        <Preview
          preview={preview.value}
          columns={preview.columns}
          note={note}
          onNote={setNote}
          onBack={back}
          onShare={share}
          pending={pending}
          fallbackFocus={() =>
            previewButton.current?.disabled ? searchInput.current : previewButton.current
          }
          failed={status === "error"}
          disabled={disabled}
        />
      )}
    </section>
  );
}

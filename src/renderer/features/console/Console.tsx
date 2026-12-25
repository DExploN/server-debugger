import { useEffect, useState } from "react";
import type { ArchiveEntry, ArchiveView, AuditEntry, AuditFilter } from "../../../contracts/audit";
import type { ContainerLogView } from "../../../contracts/session";
import { ide } from "../../platform/ide";
import { Dialog } from "../../ui/Dialog";

const statuses: Record<AuditEntry["status"], string> = {
  ok: "Выполнено",
  error: "Ошибка",
  partial: "Выполнено частично",
  unknown: "Неизвестный исход",
  withheld: "Результат скрыт",
};

function operationDetails(row: ArchiveEntry) {
  if (!("version" in row)) return [];
  switch (row.type) {
    case "SQL":
      return [
        row.dbms,
        row.database,
        row.mode,
        row.rowCount === undefined ? undefined : `Строк ${row.rowCount}`,
      ];
    case "SFTP":
      return [row.action === "copy" ? "Копирование" : "Чтение", ...(row.paths ?? [])];
    case "SSH":
      return [
        row.container?.operation,
        row.container?.id,
        row.headers,
        row.args,
        row.stdin === undefined ? undefined : `stdin\n${row.stdin}`,
      ];
  }
}

function Operation({
  row,
  chatLabel,
  live,
}: {
  row: ArchiveEntry;
  chatLabel: string;
  live: boolean;
}) {
  const modern = "version" in row;
  const code = "code" in row ? row.code : undefined;
  const details = operationDetails(row);
  const [output, setOutput] = useState<ContainerLogView | null>();
  const [open, setOpen] = useState(false);
  const { chatId, seq } = row;
  useEffect(() => {
    if (!live || !open) return;
    let revision = 0;
    function refresh() {
      const own = ++revision;
      setOutput(undefined);
      void ide.readContainerLog(chatId, seq).then(
        (value) => {
          if (own === revision) setOutput(value.command === undefined ? null : value);
        },
        () => {
          if (own === revision) setOutput(null);
        },
      );
    }
    const unsubscribe = ide.onChange(refresh);
    refresh();
    return () => {
      revision++;
      unsubscribe();
    };
  }, [chatId, live, open, seq]);
  function show(value: boolean) {
    setOutput(undefined);
    setOpen(value);
  }
  return (
    <article>
      <strong>
        №{row.seq} · {new Date(row.at).toLocaleTimeString("ru")} · {row.target} ·{" "}
        {row.type === "legacy" ? "Операция" : row.type} · {chatLabel}
      </strong>
      {code !== undefined && <span> · код {code}</span>}
      {modern && (
        <div>
          {statuses[row.status]}
          {row.truncated && " · Вывод усечён"}
        </div>
      )}
      {details.some(Boolean) && <pre>{details.filter(Boolean).join("\n")}</pre>}
      {((open && output?.command) || row.text) && (
        <pre>{(open && output?.command) || row.text}</pre>
      )}
      {live && modern && row.type === "SSH" && (
        <>
          <button type="button" aria-expanded={open} onClick={() => show(!open)}>
            {open ? "Свернуть вывод" : "Показать вывод"}
          </button>
          {open &&
            (output === null ? (
              <p>Вывод недоступен.</p>
            ) : (
              output && (
                <div>
                  <pre>
                    stdout{output.format === "base64" ? " (base64)" : ""}
                    {"\n"}
                    {output.stdout}
                  </pre>
                  <pre>
                    stderr{"\n"}
                    {output.stderr}
                  </pre>
                  {output.error && <pre>{output.error}</pre>}
                  {output.truncated && <p>Вывод усечён.</p>}
                </div>
              )
            ))}
        </>
      )}
      {modern && row.stdout !== undefined && (
        <pre>
          stdout{"\n"}
          {row.stdout}
        </pre>
      )}
      {modern && row.stderr !== undefined && (
        <pre>
          stderr{"\n"}
          {row.stderr}
        </pre>
      )}
      {modern && row.error !== undefined && (
        <pre>
          Ошибка{"\n"}
          {row.error}
        </pre>
      )}
      {!modern && row.output !== undefined && <pre>{row.output}</pre>}
      {!modern && (row.type === "SQL" || row.type === "legacy") && (
        <div>Старый журнал · результат скрыт</div>
      )}
    </article>
  );
}

export function Console({ chatId, onClose }: { chatId?: string; onClose: () => void }) {
  const [live, setLive] = useState<readonly AuditEntry[]>([]);
  const [archive, setArchive] = useState<ArchiveView>();
  const [chat, setChat] = useState(chatId ?? "");
  const [server, setServer] = useState("");
  const [search, setSearch] = useState("");
  const [step, setStep] = useState(1);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let revision = 0;
    function refresh() {
      const own = ++revision;
      ide.auditEntries().then(
        (rows) => {
          if (own === revision) {
            setLive(rows);
            setReadFailed(false);
          }
        },
        () => {
          if (own === revision) setReadFailed(true);
        },
      );
    }
    const unsubscribe = ide.onChange(refresh);
    refresh();
    return () => {
      revision++;
      unsubscribe();
    };
  }, []);

  const entries = archive?.entries ?? live;
  const chats = new Map(entries.map((row) => [row.chatId, row.chat]));
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of chats.values()) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const chatLabel = (id: string) => {
    const name = chats.get(id);
    return name ? (duplicates.has(name) ? `${name} (${id})` : name) : id;
  };
  const servers = new Set(entries.map((row) => row.target));
  const scoped = entries.filter(
    (row) => (!chat || row.chatId === chat) && (!server || row.target === server),
  );
  const query = search.toLowerCase();
  const matches = scoped.filter((row) =>
    [...Object.values(row), ...operationDetails(row)].some(
      (value: unknown) =>
        (typeof value === "string" || typeof value === "number") &&
        String(value).toLowerCase().includes(query),
    ),
  );
  const shown = archive ? Math.min(step, matches.length) : matches.length;

  function resetFilters(nextChat: string) {
    setChat(nextChat);
    setServer("");
    setSearch("");
    setStep(1);
    setNotice("");
    setError("");
  }

  async function load() {
    setBusy(true);
    setError("");
    try {
      const next = await ide.loadArchive();
      if (next) {
        setArchive(next);
        resetFilters("");
      }
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError("");
    setNotice("");
    const filter: AuditFilter = {
      ...(chat && { chatId: chat }),
      ...(server && { serverId: server }),
    };
    try {
      const name = await ide.exportLog(
        archive ? { kind: "archive", id: archive.id } : { kind: "live" },
        filter,
      );
      setNotice(`Сохранено в archives/${name}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={archive ? "Консоль · архив без выполнения" : "Консоль · журнал операций"}
      onClose={onClose}
      wide
    >
      <div className="console-controls">
        <select
          aria-label="Чат"
          value={chat}
          onChange={(event) => {
            setChat(event.currentTarget.value);
            setStep(1);
          }}
        >
          <option value="">Вся сессия</option>
          {!archive && chatId && <option value={chatId}>Текущий чат</option>}
          {[...chats]
            .filter(([id]) => archive || id !== chatId)
            .map(([id]) => (
              <option key={id} value={id}>
                {chatLabel(id)}
              </option>
            ))}
        </select>
        <select
          aria-label="Сервер"
          value={server}
          onChange={(event) => {
            setServer(event.currentTarget.value);
            setStep(1);
          }}
        >
          <option value="">Все серверы</option>
          {[...servers].map((id) => (
            <option key={id}>{id}</option>
          ))}
        </select>
        <input
          type="search"
          aria-label="Поиск по журналу"
          data-dialog-autofocus
          value={search}
          onChange={(event) => {
            setSearch(event.currentTarget.value);
            setStep(1);
          }}
        />
      </div>
      {archive?.approximateOrder && (
        <p>Номера восстановлены из строк файла. Точный порядок между файлами неизвестен.</p>
      )}
      <div className="console-log" role="region" aria-label="Операции" tabIndex={0}>
        {shown
          ? matches
              .slice(0, shown)
              .map((row) => (
                <Operation
                  key={`${archive?.id ?? "live"}:${row.chatId}:${row.seq}`}
                  row={row}
                  chatLabel={chatLabel(row.chatId)}
                  live={!archive}
                />
              ))
          : "Нет операций"}
      </div>
      <div className="console-controls">
        {archive ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setArchive(undefined);
              resetFilters(chatId ?? "");
            }}
          >
            К сессии
          </button>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              load().catch(() =>
                setError(
                  "Не удалось открыть JSONL из каталога archives. Допускается до 10 МиБ и 10 000 строк.",
                ),
              );
            }}
          >
            Загрузить JSONL
          </button>
        )}
        <button
          type="button"
          disabled={busy || !scoped.length}
          onClick={() => {
            save().catch(() => setError("Не удалось сохранить JSONL."));
          }}
        >
          Скачать JSONL
        </button>
        {archive && (
          <>
            <span aria-live="polite">
              {shown} / {matches.length}
            </span>
            <button type="button" disabled={shown <= 1} onClick={() => setStep(shown - 1)}>
              Назад
            </button>
            <button
              type="button"
              disabled={shown >= matches.length}
              onClick={() => setStep(shown + 1)}
            >
              Далее
            </button>
          </>
        )}
      </div>
      {notice && <div role="status">{notice}</div>}
      {(error || (!archive && readFailed)) && (
        <div role="alert">{error || "Не удалось прочитать журнал."}</div>
      )}
    </Dialog>
  );
}

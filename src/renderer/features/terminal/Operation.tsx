import { memo, useEffect, useId, useState } from "react";
import type { TerminalEntry, TerminalOutcome } from "../../../contracts/terminal";

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const reasons = {
  "host-key": "Ключ сервера не принят",
  authentication: "Ошибка аутентификации",
  connection: "Ошибка подключения",
  cancelled: "Отменено",
  timeout: "Время ожидания истекло",
  "status-lost": "Связь прервана",
  "target-revoked": "Доступ к серверу отозван",
  io: "Ошибка ввода-вывода",
};

function Stamp({
  at,
  startedAt,
  outcome,
}: {
  at: number;
  startedAt: number;
  outcome: TerminalOutcome | undefined;
}) {
  const id = useId();
  const [hovered, hover] = useState(false);
  const [focused, focus] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const [now, setNow] = useState(Date.now);
  const shown = !dismissed && (hovered || focused);
  useEffect(() => {
    if (!shown) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      dismiss(true);
    }
    window.addEventListener("keydown", escape, true);
    const timer = outcome ? undefined : window.setInterval(() => setNow(Date.now()), 250);
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.clearInterval(timer);
    };
  }, [shown, outcome]);
  const duration = outcome?.durationMs ?? Math.max(0, now - startedAt);
  const status = outcome?.status;
  return (
    <span
      className="terminal-stamp"
      onPointerEnter={() => {
        setNow(Date.now());
        hover(true);
        dismiss(false);
      }}
      onPointerLeave={() => hover(false)}
    >
      <time
        data-terminal-text
        dateTime={new Date(at).toISOString()}
        tabIndex={0}
        aria-describedby={id}
        onFocus={() => {
          setNow(Date.now());
          focus(true);
          dismiss(false);
        }}
        onBlur={() => focus(false)}
      >
        {clock.format(at)}
      </time>
      <span id={id} role="tooltip" hidden={!shown} className={status ?? "running"}>
        {status === "ok"
          ? "✓ Выполнено"
          : status === "error"
            ? "✗ Ошибка"
            : status === "unknown"
              ? "Исход неизвестен"
              : "◌ Выполняется"}
        {" · "}
        {duration < 1000 ? `${duration} мс` : `${(duration / 1000).toFixed(1)} с`}
        {outcome?.reason && ` · ${reasons[outcome.reason]}`}
        {outcome?.exitCode != null && ` · Код завершения ${outcome.exitCode}`}
      </span>
    </span>
  );
}

export const Operation = memo(function Operation({
  serverId,
  entries,
  stdinOpen,
  onStdinToggle,
}: {
  serverId: string;
  entries: readonly TerminalEntry[];
  stdinOpen: boolean;
  onStdinToggle: (id: number, opened: boolean) => void;
}) {
  const { operation } = entries.at(-1)!;
  let dispatch;
  let outcome;
  let progress;
  const stdin: string[] = [];
  const binary = new Map<string, { seq: number; bytes: number }>();
  const output: { seq: number; stream: string; parts: string[]; bytes?: number }[] = [];
  for (const { seq, event } of entries) {
    switch (event.kind) {
      case "sent":
        dispatch = event.dispatch;
        break;
      case "finish":
        outcome = event.outcome;
        break;
      case "progress":
        progress = event;
        break;
      case "stdin":
        stdin.push(event.text);
        break;
      case "binary":
        binary.set(event.stream, { seq: binary.get(event.stream)?.seq ?? seq, bytes: event.bytes });
        break;
      case "output": {
        if (event.text === null) break;
        const last = output.at(-1);
        if (last?.stream === event.stream) last.parts.push(event.text);
        else output.push({ seq, stream: event.stream, parts: [event.text] });
        break;
      }
    }
  }
  for (const [stream, record] of binary) output.push({ ...record, stream, parts: [] });
  output.sort((left, right) => left.seq - right.seq);
  const command =
    dispatch?.kind === "ssh"
      ? dispatch.command
      : dispatch &&
        `${dispatch.direction === "read" ? "get" : "put"} ${dispatch.path}${dispatch.peerPath ? ` · ${dispatch.peerPath}` : ""}`;
  const summary =
    outcome?.delivery === "not-sent"
      ? `Подключение к ${serverId} · Команда не отправлена${outcome.reason ? ` · ${reasons[outcome.reason]}` : ""}`
      : operation.sent
        ? "Начало операции вытеснено"
        : `Подключение к ${serverId}${outcome ? " · Отправка не подтверждена" : "…"}`;
  return (
    <article className="terminal-operation" data-operation={operation.id}>
      <header className="terminal-command">
        <code data-terminal-text>
          {command === undefined ? (
            summary
          ) : (
            <>
              <span className="terminal-prompt">
                {dispatch?.kind === "ssh" ? `${serverId}:~$ ` : "sftp> "}
              </span>
              <span className="terminal-dispatch">{command}</span>
            </>
          )}
        </code>
        <Stamp
          at={operation.sent?.at ?? operation.startedAt}
          startedAt={operation.startedAt}
          outcome={outcome}
        />
      </header>
      {stdin.length > 0 && (
        <details
          open={stdinOpen}
          onToggle={(event) => onStdinToggle(operation.id, event.currentTarget.open)}
        >
          <summary>stdin</summary>
          <pre data-terminal-text aria-label="Стандартный ввод">
            {stdin.map((part, index) => (
              <span key={index}>{part}</span>
            ))}
          </pre>
        </details>
      )}
      {output.map(({ seq, stream, parts, bytes }) => (
        <pre
          key={seq}
          data-terminal-text
          className={stream}
          aria-label={stream === "stderr" ? "Поток ошибок" : "Стандартный вывод"}
        >
          {stream === "stderr" && <span className="terminal-stderr">stderr </span>}
          {bytes === undefined
            ? parts.map((part, index) => <span key={index}>{part}</span>)
            : `[Бинарные данные · ${bytes} байт]`}
        </pre>
      ))}
      {progress && (
        <div className="terminal-progress" data-terminal-text>
          {progress.bytes}
          {progress.total !== null && <> / {progress.total}</>} байт
          {progress.total !== null && (
            <progress
              aria-label="Передача SFTP"
              max={Math.max(1, progress.total)}
              value={progress.total === 0 ? 1 : progress.bytes}
            />
          )}
        </div>
      )}
    </article>
  );
});

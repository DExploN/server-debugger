import { useRef, useState } from "react";
import { sameFile } from "../../../contracts/files";
import type { CompareProposal, CopyResult, FilePair, FileRef } from "../../../contracts/files";
import type { ServerView } from "../../../contracts/session";
import { ide } from "../../platform/ide";

const reasons = {
  source: "Не удалось прочитать файл источника.",
  destination: "Не удалось прочитать файл назначения.",
  "source-permission": "Нет прав на чтение файла источника.",
  "destination-permission": "Нет прав на чтение файла назначения.",
  preview: "Различия не помещаются в текстовый просмотр или файл не является текстом UTF-8.",
  unconfigured: "Для выбранных узлов не настроена доверенная область SFTP.",
  stale: "Сравнение устарело. Сравните файлы снова.",
};

const copyMessages: Record<CopyResult, string> = {
  ok: "Файл перезаписан.",
  "ok-audit-failed": "Файл перезаписан. Не удалось сохранить итог в журнале.",
  denied: "Замена отклонена. Сравните файлы снова.",
  conflict: "Содержимое изменилось. Сравните файлы снова.",
  error: "Ошибка при замене файла. Сравните файлы снова.",
  unknown: "Исход замены неизвестен. Сравните файлы снова.",
  STALE: reasons.stale,
};

export function DiffLines({ lines }: { lines: readonly string[] }) {
  return <pre aria-label="Различия">{lines.join("\n")}</pre>;
}

export function FilePath({ path }: { path: string }) {
  const visible = path.replace(/[\\\p{Cc}\p{Cf}\p{Z}]/gu, (char) =>
    char === "\\"
      ? "\\\\"
      : char
          .split("")
          .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
          .join(""),
  );
  return <code>{visible}</code>;
}

export function comparisonHeadingId(proposalId: string) {
  return `comparison-${proposalId}`;
}

interface CompareProps {
  proposal: CompareProposal;
  servers: readonly ServerView[];
  disabled?: boolean;
}

export function Compare({ proposal, servers, disabled }: CompareProps) {
  const titleId = comparisonHeadingId(proposal.id);
  const [pair, setPair] = useState<FilePair>(proposal);
  const [message, setMessage] = useState("");
  const [consumed, setConsumed] = useState<string>();
  const [busy, setBusy] = useState<"change" | "compare" | "copy">();
  const [pairAccepted, setPairAccepted] = useState(true);
  const sequence = useRef(0);
  const diff =
    busy || !sameFile(pair.from, proposal.from) || !sameFile(pair.to, proposal.to)
      ? null
      : proposal.result;
  const { from, to } = pair;
  const label = (ref: FileRef) =>
    servers.find(({ id }) => id === ref.serverId)?.label ?? "Выберите узел";
  const direction = `${label(from)} → ${label(to)}`;
  const valid =
    from.serverId !== to.serverId &&
    servers.some(({ id }) => id === from.serverId) &&
    servers.some(({ id }) => id === to.serverId);

  function run(
    kind: NonNullable<typeof busy>,
    operation: (current: () => boolean) => Promise<void>,
  ) {
    const request = ++sequence.current;
    const current = () => sequence.current === request;
    setBusy(kind);
    setMessage("");
    function finish() {
      if (current()) setBusy(undefined);
    }
    operation(current).then(finish, () => {
      if (current()) setMessage("Не удалось выполнить файловую операцию.");
      finish();
    });
  }

  function change(next: FilePair) {
    setPair(next);
    setPairAccepted(false);
    run("change", async (current) => {
      await ide.changePair(proposal.id, next.from, next.to);
      if (current()) setPairAccepted(true);
    });
  }

  function endpoint(side: keyof FilePair, title: string) {
    return (
      <label>
        {title}{" "}
        <select
          value={pair[side].serverId}
          disabled={disabled || busy === "change"}
          onChange={({ currentTarget }) =>
            change({ ...pair, [side]: { ...pair[side], serverId: currentTarget.value } })
          }
        >
          <option value="">Выберите узел</option>
          {servers.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>{" "}
        <FilePath path={pair[side].path} />
      </label>
    );
  }

  return (
    <section className="approval-card" aria-labelledby={titleId}>
      <h3 id={titleId} tabIndex={-1}>
        Сравнение конфигураций nginx
      </h3>
      <p>{endpoint("from", "Источник")}</p>
      <p>{endpoint("to", "Назначение")}</p>
      <p>{direction}</p>
      {!valid && <p>Выберите два разных узла в этом чате.</p>}
      <div className="approval-actions">
        <button
          type="button"
          disabled={disabled || busy === "change"}
          onClick={() => change({ from: to, to: from })}
        >
          Поменять направление
        </button>
        <button
          type="button"
          disabled={disabled || !!busy || !valid || !pairAccepted}
          onClick={() =>
            run("compare", async () => {
              await ide.compareFiles(proposal.id, from, to);
            })
          }
        >
          Сравнить
        </button>
      </div>
      {diff?.kind === "equal" && <p role="status">Файлы совпадают</p>}
      {diff?.kind === "unavailable" && <p role="alert">{reasons[diff.reason]}</p>}
      {diff?.kind === "different" && diff.id !== consumed && valid && (
        <>
          <DiffLines lines={diff.lines} />
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setConsumed(diff.id);
              run("copy", async (current) => {
                const result = await ide.requestCopy(diff.id);
                if (current()) setMessage(copyMessages[result]);
              });
            }}
          >
            Копировать {direction}
          </button>
        </>
      )}
      {busy === "compare" && <p role="status">Сравнение файлов…</p>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}

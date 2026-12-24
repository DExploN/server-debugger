import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { WorkbenchPrompt } from "../../../contracts/approval";
import { ide } from "../../platform/ide";
import { QueryCard } from "../sql/public";
import { Command } from "./Command";
import { Fields } from "./Fields";
import { DiffLines, FilePath, comparisonHeadingId } from "../files/public";
import { Dialog } from "../../ui/Dialog";
import type { ServerView } from "../../../contracts/session";

interface PromptProps {
  prompt: WorkbenchPrompt;
  disabled?: boolean;
  onDevelop?(this: void, id: string): Promise<void>;
  servers?: readonly ServerView[];
  fallbackFocus?(this: void): void;
}

export function Prompt({
  prompt,
  disabled,
  servers,
  onDevelop,
  fallbackFocus,
}: PromptProps): ReactElement {
  const titleId = useId();
  const used = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const restore = useRef(false);
  const focusFallback = useEffectEvent(() => fallbackFocus?.());
  useLayoutEffect(() => {
    const element = panel.current;
    return () => {
      if (!restore.current && !element?.contains(document.activeElement)) return;
      queueMicrotask(() => {
        if (document.activeElement === document.body) focusFallback();
      });
    };
  }, []);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const { id, kind } = prompt;
  if (kind === "sql" || kind === "sql-result")
    return <QueryCard item={prompt} disabled={disabled} {...(onDevelop && { onDevelop })} />;
  const label = (id: string) => servers?.find((server) => server.id === id)?.label ?? id;
  const title =
    kind === "container"
      ? "Разрешить доступ к контейнеру?"
      : kind === "fields"
        ? prompt.schema.title
        : kind === "template"
          ? "Чтение по шаблону"
          : kind === "file-read"
            ? "Чтение файла через SFTP"
            : "Согласование команды";

  function answer(run: () => Promise<void>) {
    if (disabled || used.current) return;
    used.current = true;
    restore.current = panel.current?.contains(document.activeElement) ?? false;
    setPending(true);
    setError(false);
    void run().catch(() => {
      used.current = false;
      setPending(false);
      setError(true);
    });
  }

  function cancel() {
    if (kind === "container") answer(() => ide.decideContainer(id, false));
    else if (kind === "fields") answer(() => ide.replyFields(id, null));
    else answer(() => ide.replyPrompt(id, { kind: "deny" }));
  }

  function allow() {
    answer(() => ide.replyPrompt(id, { kind: "allow" }));
  }

  if (kind === "file-copy") {
    const { from, to, lines } = prompt;
    return (
      <Dialog
        title="Подтвердите перезапись"
        onClose={cancel}
        fallbackFocus={() => document.getElementById(comparisonHeadingId(prompt.proposalId))}
      >
        <p>
          {label(from.serverId)} → {label(to.serverId)}
        </p>
        <p>
          Источник <FilePath path={from.path} /> на {label(from.serverId)}
        </p>
        <p>
          Назначение <FilePath path={to.path} /> на {label(to.serverId)}
        </p>
        <p>Без перезапуска nginx</p>
        <DiffLines lines={lines} />
        <div className="approval-actions">
          <button
            type="button"
            data-dialog-autofocus
            disabled={disabled || pending}
            onClick={cancel}
          >
            Отмена
          </button>
          <button
            className="primary-action"
            type="button"
            disabled={disabled || pending}
            onClick={allow}
          >
            Перезаписать на {label(to.serverId)}
          </button>
        </div>
        {error && <p role="alert">Решение отклонено.</p>}
      </Dialog>
    );
  }

  return (
    <section
      className="approval-card"
      ref={panel}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        event.preventDefault();
        cancel();
      }}
    >
      <h3 id={titleId} tabIndex={-1} data-prompt-heading>
        {title}
      </h3>
      {kind === "container" ? (
        <>
          <p>Узел: {prompt.serverId}</p>
          {prompt.containerName && <p>Контейнер: {prompt.containerName}</p>}
          <p>
            Экземпляр: <code>{prompt.containerId}</code>
          </p>
          {prompt.reason && <p>{prompt.reason}</p>}
          <p>
            Решение действует для этого экземпляра в этом чате до удаления узла из чата, смены его
            привязки или закрытия чата.
          </p>
          <div className="approval-actions">
            <button type="button" disabled={disabled || pending} onClick={cancel}>
              Отклонить
            </button>
            <button
              type="button"
              disabled={disabled || pending}
              onClick={() => answer(() => ide.decideContainer(id, true))}
            >
              Разрешить доступ
            </button>
          </div>
        </>
      ) : kind === "fields" ? (
        <Fields
          schema={prompt.schema}
          disabled={Boolean(disabled || pending)}
          onReply={(values) => answer(() => ide.replyFields(id, values))}
        />
      ) : kind === "file-read" ? (
        <>
          <p>
            {label(prompt.file.serverId)} · <FilePath path={prompt.file.path} />
          </p>
          <div className="approval-actions">
            <button type="button" disabled={disabled || pending} onClick={cancel}>
              Отмена
            </button>
            <button type="button" disabled={disabled || pending} onClick={allow}>
              Прочитать
            </button>
          </div>
        </>
      ) : (
        <Command
          prompt={prompt}
          disabled={Boolean(disabled || pending)}
          onReply={(decision) => answer(() => ide.replyPrompt(id, decision))}
          onDevelop={() =>
            answer(() => (onDevelop ? onDevelop(id) : ide.replyPrompt(id, { kind: "develop" })))
          }
          onTemplate={(allow) => answer(() => ide.decideTemplate(prompt.templateId, allow))}
        />
      )}
      {error && <p role="alert">Решение отклонено.</p>}
    </section>
  );
}

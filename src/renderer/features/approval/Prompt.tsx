import { useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { WorkbenchPrompt } from "../../../contracts/approval";
import { ide } from "../../platform/ide";
import { Command } from "./Command";
import { Fields } from "./Fields";

interface PromptProps {
  prompt: WorkbenchPrompt;
  disabled?: boolean;
  fallbackFocus?(this: void): void;
}

export function Prompt({ prompt, disabled, fallbackFocus }: PromptProps): ReactElement {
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
  const [declining, setDeclining] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const { id, kind } = prompt;
  const title =
    kind === "container"
      ? "Разрешить доступ к контейнеру?"
      : kind === "fields"
        ? prompt.schema.title
        : kind === "template"
          ? "Чтение по шаблону"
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

  return (
    <section
      className="approval-card"
      ref={panel}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.stopPropagation();
        event.preventDefault();
        if (kind === "command" && (prompt.agentSshExec || prompt.reasons?.agent)) {
          if (!disabled && !used.current && !event.repeat) setDeclining(!declining);
        } else {
          cancel();
        }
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
      ) : (
        <Command
          prompt={prompt}
          disabled={Boolean(disabled || pending)}
          declining={declining}
          onDeclining={setDeclining}
          onReply={(decision) => answer(() => ide.replyPrompt(id, decision))}
          onTemplate={(allow) => answer(() => ide.decideTemplate(prompt.templateId, allow))}
        />
      )}
      {error && <p role="alert">Решение отклонено.</p>}
    </section>
  );
}

import { declineReasonMaxLength, sshCommandMaxLength } from "../../../contracts/approval";
import { useLayoutEffect, useRef, useState } from "react";
import type { CommandPrompt, PromptDecision } from "../../../contracts/approval";

const effects = { read: "Чтение", write: "Изменение", unknown: "Эффект неизвестен" };

export function Command({
  prompt,
  disabled,
  declining,
  onDeclining,
  onReply,
  onTemplate,
}: {
  prompt: CommandPrompt;
  disabled: boolean;
  declining: boolean;
  onDeclining(this: void, open: boolean): void;
  onReply(this: void, decision: PromptDecision): void;
  onTemplate(this: void, allow: boolean): void;
}) {
  const { reasons } = prompt;
  const [text, setText] = useState(prompt.text);
  const [target, setTarget] = useState(prompt.sshExec?.target ?? "");
  const changed = text !== prompt.text || (prompt.sshExec && target !== prompt.sshExec.target);
  const exceedsLimit = prompt.editable && text.length > sshCommandMaxLength;
  const unambiguous = prompt.targetIds.length === 1;
  const cancel = useRef<HTMLButtonElement>(null);
  const reason = useRef<HTMLTextAreaElement>(null);
  const wasDeclining = useRef(false);
  useLayoutEffect(() => {
    if (declining) reason.current?.focus();
    else if (wasDeclining.current) cancel.current?.focus();
    wasDeclining.current = declining;
  }, [declining]);
  return (
    <fieldset disabled={disabled}>
      <p>Сервер: {prompt.sshExec?.target ?? prompt.targetIds.join(", ")}</p>
      {prompt.containerId && (
        <p>
          Экземпляр: <code>{prompt.containerId}</code>
        </p>
      )}
      {reasons && !changed && (
        <div className="approval-reasons">
          <strong>Почему нужно подтверждение</strong>
          {prompt.agentSshExec && (
            <div>
              Агент не нашёл подходящего плагина и предложил прямой вызов <code>ssh-exec</code>.
            </div>
          )}
          {reasons.matches.length > 0 && (
            <div>
              Фильтр обнаружил{" "}
              {reasons.matches.map((match, index) => (
                <span key={match}>
                  {index > 0 && ", "}
                  <code>{match}</code>
                </span>
              ))}{" "}
              в команде
              {!prompt.agentSshExec && (
                <>
                  {" "}
                  плагина <code>{reasons.toolId}</code>
                </>
              )}
              .
            </div>
          )}
          {reasons.disabledSudo.map((group) => (
            <div key={group}>
              Автоматический <code>sudo</code> для {group === "docker" ? "Docker" : "системы"}{" "}
              выключен. Разрешение действует только на этот запуск.
            </div>
          ))}
        </div>
      )}
      {prompt.purpose && <p>{prompt.purpose}</p>}
      <p>{effects[prompt.effect]}</p>
      {!changed && prompt.warning && <p role="alert">{prompt.warning}</p>}
      {prompt.edited && <p role="status">Проверьте новую редакцию команды.</p>}
      {prompt.editable && prompt.sshExec && prompt.sshExec.targets.length > 1 && (
        <label>
          Сервер исполнения
          <select
            value={target}
            disabled={declining}
            onChange={(event) => setTarget(event.currentTarget.value)}
          >
            {prompt.sshExec.targets.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </label>
      )}
      {prompt.editable ? (
        <label>
          Команда
          <textarea
            rows={3}
            spellCheck={false}
            value={text}
            disabled={declining}
            onChange={(event) => setText(event.currentTarget.value)}
          />
        </label>
      ) : (
        <pre aria-label="Проверенная команда">{prompt.text}</pre>
      )}
      {exceedsLimit && <p role="alert">Предел команды {sshCommandMaxLength} символов.</p>}
      {prompt.stdin !== null && (
        <>
          <p>Этот запуск получит показанный стандартный ввод.</p>
          <pre aria-label="Стандартный ввод">{prompt.stdin || "(пустой ввод)"}</pre>
        </>
      )}
      {prompt.arguments.length > 0 && (
        <ul>
          {prompt.arguments.map((argument, index) => (
            <li key={index}>{argument}</li>
          ))}
        </ul>
      )}
      {prompt.sshExec && <pre aria-label="Пояснения к командам">{prompt.sshExec.details}</pre>}
      {reasons?.agent && reasons.matches.length > 0 && !changed && (
        <p>Результат получит агент. Он может содержать секреты.</p>
      )}
      {!declining && (changed || !unambiguous) && (
        <p>Для запуска сначала отправьте агенту новую редакцию для пояснения.</p>
      )}
      {declining ? (
        <Decline reasonInput={reason} onBack={() => onDeclining(false)} onReply={onReply} />
      ) : (
        <div className="approval-actions">
          <button
            type="button"
            ref={cancel}
            onClick={() =>
              prompt.agentSshExec || reasons?.agent ? onDeclining(true) : onReply({ kind: "deny" })
            }
          >
            Отмена
          </button>
          {prompt.editable && (changed || !unambiguous) ? (
            <button
              type="button"
              disabled={!text.trim() || !target || exceedsLimit}
              onClick={() => onReply({ kind: "edit", command: text, target })}
            >
              Проверить редакцию
            </button>
          ) : (
            <button
              className="primary-action"
              type="button"
              disabled={!unambiguous}
              onClick={() => onReply({ kind: "allow" })}
            >
              {prompt.kind === "template" || reasons ? "Выполнить один раз" : "Выполнить"}
            </button>
          )}
        </div>
      )}
      {prompt.kind === "template" && (
        <>
          <p>
            Допуск сохраняется в профиле и применяется к следующим проверенным вызовам чтения в
            чатах с доступом к выбранным серверам и экземплярам.
          </p>
          <div className="approval-actions">
            <button type="button" onClick={() => onTemplate(false)}>
              Отклонить допуск шаблона
            </button>
            <button type="button" onClick={() => onTemplate(true)}>
              Разрешить шаблон чтения
            </button>
          </div>
        </>
      )}
    </fieldset>
  );
}

function Decline({
  reasonInput,
  onBack,
  onReply,
}: {
  reasonInput: React.Ref<HTMLTextAreaElement>;
  onBack(this: void): void;
  onReply(this: void, decision: PromptDecision): void;
}) {
  const [reason, setReason] = useState("");
  const exceedsLimit = reason.length > declineReasonMaxLength;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!exceedsLimit) onReply({ kind: "decline", ...(reason.trim() && { reason }) });
      }}
    >
      <label>
        Причина отказа (необязательно)
        <textarea
          ref={reasonInput}
          rows={3}
          placeholder="Например, покажи только запущенные контейнеры"
          value={reason}
          aria-invalid={exceedsLimit}
          onChange={(event) => setReason(event.currentTarget.value)}
        />
      </label>
      {exceedsLimit && <p role="alert">Сократите причину до {declineReasonMaxLength} символов.</p>}
      <div className="approval-actions">
        <button type="button" onClick={onBack}>
          Назад
        </button>
        <button type="submit" disabled={exceedsLimit}>
          Отклонить команду
        </button>
      </div>
    </form>
  );
}

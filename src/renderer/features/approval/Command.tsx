import { sshCommandMaxLength } from "../../../contracts/approval";
import { useState } from "react";
import type { CommandPrompt, PromptDecision } from "../../../contracts/approval";

const effects = { read: "Чтение", write: "Изменение", unknown: "Эффект неизвестен" };

export function Command({
  prompt,
  disabled,
  onReply,
  onTemplate,
}: {
  prompt: CommandPrompt;
  disabled: boolean;
  onReply(this: void, decision: PromptDecision): void;
  onTemplate(this: void, allow: boolean): void;
}) {
  const [text, setText] = useState(prompt.text);
  const [target, setTarget] = useState(prompt.sshExec?.target ?? "");
  const changed = text !== prompt.text || (prompt.sshExec && target !== prompt.sshExec.target);
  const exceedsLimit = text.length > sshCommandMaxLength;
  const unambiguous = prompt.targetIds.length === 1;
  return (
    <fieldset disabled={disabled}>
      <p>Сервер: {prompt.sshExec?.target ?? prompt.targetIds.join(", ")}</p>
      {prompt.containerId && (
        <p>
          Экземпляр: <code>{prompt.containerId}</code>
        </p>
      )}
      <p>{prompt.purpose}</p>
      <p>{effects[prompt.effect]}</p>
      {prompt.warning && <p role="alert">{prompt.warning}</p>}
      {prompt.edited && <p role="status">Проверьте новую редакцию команды.</p>}
      {prompt.editable && prompt.sshExec && prompt.sshExec.targets.length > 1 && (
        <label>
          Сервер исполнения
          <select value={target} onChange={(event) => setTarget(event.currentTarget.value)}>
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
      {(changed || !unambiguous) && (
        <p>Для запуска сначала отправьте агенту новую редакцию для пояснения.</p>
      )}
      <div className="approval-actions">
        <button type="button" onClick={() => onReply({ kind: "deny" })}>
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
            {prompt.kind === "template" ? "Выполнить один раз" : "Выполнить"}
          </button>
        )}
      </div>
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

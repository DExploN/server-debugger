import { useState } from "react";
import { diagnosticMessage, ide } from "../../platform/ide";
import { Dialog } from "../../ui/Dialog";
import { useChat, type ChatProps } from "./store";

const labels = {
  ready: "Проверка пройдена",
  pending: "Идёт проверка…",
  failed: "Проверка не пройдена",
};

export function SelfCheck({ chatId, busy }: ChatProps & { busy?: boolean }) {
  const { chat, draft, ready, turn } = useChat(chatId);
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState<"starting" | "failed">();
  const check = chat?.agent?.check;
  if (!check) return null;

  const { status, refusal } = check;
  const title = "Самодиагностика чата";
  const name = title + " · " + labels[status];
  const active = busy || !!turn || !!chat.queue?.attempt || !!chat.queue?.stopping;
  const pending = status === "pending";
  if (pending && request === "failed") setRequest(undefined);
  const disabled = !ready || active || !!draft.pending || pending || request === "starting";

  function retry() {
    if (disabled || !ide.checkChat) return;
    setRequest("starting");
    ide.checkChat(chatId).then(
      () => setRequest(undefined),
      () => setRequest("failed"),
    );
  }

  return (
    <>
      <button
        className="check-button"
        type="button"
        data-check={status}
        aria-haspopup="dialog"
        aria-label={name}
        title={name}
        onClick={() => setOpen(true)}
      />
      {open && (
        <Dialog title={title} onClose={() => setOpen(false)}>
          <div className="check-details" data-check={status}>
            <div className="check-status" role="status">
              {labels[status]}
            </div>
            {status === "failed" ? (
              <p role="alert">
                {diagnosticMessage(refusal) ??
                  "Не удалось подтвердить ограничения команд. Отправка заблокирована."}
              </p>
            ) : (
              <p>
                {pending
                  ? "Проверяем вход в ChatGPT и ограничения Codex на этом компьютере."
                  : "Codex готов к работе. Проверка выполнена локально, без подключения к серверам."}
              </p>
            )}
            <dl>
              <dt>Вход в ChatGPT</dt>
              <dd>
                {pending
                  ? "Проверяется"
                  : status === "ready" || refusal?.code === "CHECK_INCOMPLETE"
                    ? "Подтверждён"
                    : "Не подтверждён"}
              </dd>
              <dt>Ограничения</dt>
              <dd>
                {pending ? "Проверяются" : status === "ready" ? "Подтверждены" : "Не подтверждены"}
                <br />
                <small>
                  Команды и дочерние процессы, SSH-клиенты, сеть, сокеты агента и ControlMaster,
                  запись файлов
                </small>
              </dd>
              <dt>CLI</dt>
              <dd>Codex {check.version}</dd>
              <dt>Профиль</dt>
              <dd>diagnostic</dd>
              <dt>Рабочая папка</dt>
              <dd>
                <code>{check.workspace}</code>
              </dd>
            </dl>
            {request === "failed" && <p role="alert">Не удалось запустить проверку.</p>}
            <footer>
              {active && <small>Дождитесь завершения хода</small>}
              <button type="button" className="primary-action" disabled={disabled} onClick={retry}>
                {status === "failed" ? "Повторить попытку" : "Повторить проверку"}
              </button>
            </footer>
          </div>
        </Dialog>
      )}
    </>
  );
}

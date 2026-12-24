import { useImperativeHandle, useRef, useState, type Ref } from "react";
import type { Draft } from "../../../contracts/development";
import { isDraftFields } from "../../../contracts/development";
import { maxMessageLength } from "../../../contracts/agent";
import { ide } from "../../platform/ide";

export function Studio({
  initial,
  onCatalog,
  onChat,
  ref,
}: {
  initial: Draft;
  ref: Ref<(leave: () => void) => void>;
  onCatalog(this: void): void;
  onChat(this: void): void;
}) {
  const [draft, setDraft] = useState(initial);
  const [name, setName] = useState(initial.name);
  const [purpose, setPurpose] = useState(initial.purpose);
  const [text, setText] = useState("");
  const [turns, setTurns] = useState(initial.turns);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const [status, setStatus] = useState("");
  const [conflict, setConflict] = useState(false);
  const { id } = draft;
  const changed = name !== draft.name || purpose !== draft.purpose;

  function show(next: Draft) {
    setDraft(next);
    setName(next.name);
    setPurpose(next.purpose);
    setConflict(false);
  }

  function perform(work: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setStatus("");
    void work().then(
      () => {
        working.current = false;
        setBusy(false);
      },
      () => {
        working.current = false;
        setStatus("Не удалось завершить действие. Повторите попытку.");
        setBusy(false);
      },
    );
  }

  async function persist() {
    if (!changed) return draft;
    const fields = { name, purpose };
    if (!isDraftFields(fields)) {
      setStatus("Заполните название и назначение.");
      return;
    }
    const next = await ide.updateDraft(id, draft.revision, fields);
    if ("code" in next) {
      setConflict(next.code === "CONFLICT");
      setStatus(
        next.code === "CONFLICT"
          ? "Черновик изменился. Загрузите актуальную редакцию."
          : "Проверьте название и назначение.",
      );
      return;
    }
    show(next);
    return next;
  }

  async function discuss() {
    if (!text.trim() || !(await persist())) return;
    await ide.startDevelopment(id);
    try {
      await ide.requestChange(id, text);
      setText("");
    } catch {
      setStatus("Запрос разработки не завершился.");
    }
    const next = await ide.readDraft(id);
    setTurns(next.turns);
    show(next);
  }

  async function publish() {
    const next = await persist();
    if (!next) return;
    const result = await ide.publishDraft(id, next.base, next.revision);
    if (result === "published" || result === "unchanged") onCatalog();
    else if (result === "superseded") setStatus("Комплект изменился во время сборки.");
    else if (result.code === "CONFLICT") setStatus("Комплект изменился. Черновик сохранён.");
    else if (result.code === "INVALID")
      setStatus("Комплект не прошёл проверку. Проверьте манифест, исходники и примеры.");
    else setStatus("Сборка или установка сейчас недоступна.");
  }

  function navigate(leave: () => void) {
    perform(async () => {
      if (await persist()) leave();
    });
  }

  useImperativeHandle(ref, () => navigate);

  return (
    <div className="plugin-pane">
      <nav aria-label="Студия" className="approval-actions studio-navigation">
        <button type="button" disabled={busy} onClick={() => navigate(onChat)}>
          К чату
        </button>
        <button type="button" disabled={busy} onClick={() => navigate(onCatalog)}>
          Каталог
        </button>
      </nav>
      <div className="plugin-studio">
        <section aria-label="Обсуждение">
          <h2>Обсуждение</h2>
          <div aria-live="polite">
            {turns.map((turn) => (
              <section key={turn.id}>
                {turn.messages.map((message) => (
                  <p className={`chat-message ${message.role}`} key={message.id}>
                    {message.text}
                  </p>
                ))}
              </section>
            ))}
          </div>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              perform(discuss);
            }}
          >
            <label>
              Запрос разработки
              <textarea
                value={text}
                maxLength={maxMessageLength}
                disabled={busy}
                onChange={(event) => setText(event.currentTarget.value)}
              />
            </label>
            <button type="submit" disabled={busy || !text.trim() || conflict}>
              Отправить
            </button>
          </form>
        </section>
        <section className="approval-card">
          <h2>Черновик утилиты</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              perform(publish);
            }}
          >
            <label>
              Название
              <input
                name="name"
                value={name}
                required
                maxLength={128}
                disabled={busy}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label>
              Назначение
              <textarea
                name="purpose"
                rows={3}
                value={purpose}
                required
                maxLength={4096}
                disabled={busy}
                onChange={(event) => setPurpose(event.currentTarget.value)}
              />
            </label>
            <h3>Исходный текст</h3>
            {draft.source ? (
              <pre aria-label="Исходный текст">{draft.source}</pre>
            ) : (
              <p>
                {draft.sourceWithheld
                  ? "Текст может содержать закрытые данные и остался в диагностике."
                  : "Нет переданного предложения."}
              </p>
            )}
            <h3>Параметры и вывод</h3>
            {Object.entries(draft.parameters).map(([key, field]) => (
              <p key={key}>
                {key} · {field.type}
                {field.required ? " · обязательный" : ""}
              </p>
            ))}
            <p>Формат вывода {draft.output}</p>
            <p>Для нового шаблона требуется отдельное разрешение.</p>
            <button className="primary-action" type="submit" disabled={busy || conflict}>
              Сохранить в каталог
            </button>
            {conflict && (
              <button
                type="button"
                disabled={busy}
                onClick={() => perform(async () => show(await ide.readDraft(id)))}
              >
                Загрузить актуальную редакцию
              </button>
            )}
          </form>
        </section>
      </div>
      <p role="status">{busy ? "Обработка черновика…" : status}</p>
    </div>
  );
}

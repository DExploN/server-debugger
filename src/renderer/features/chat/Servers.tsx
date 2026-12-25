import { useRef, useState } from "react";
import { ide } from "../../platform/ide";
import { Dialog } from "../../ui/Dialog";
import { useChat, type ChatProps } from "./store";

export function Servers({ chatId }: ChatProps) {
  const { chat, ready, servers, targetImport, revision } = useChat(chatId);
  const [opened, setOpened] = useState<{
    revision: number | undefined;
    imported: number | undefined;
  }>();
  const stale = opened?.imported !== targetImport?.revision;
  const paused = targetImport !== undefined && targetImport.status !== "ready";
  const [selection, setSelection] = useState<readonly string[]>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);

  async function apply() {
    if (!selection || !ready || saving || stale) return;
    setSaving(true);
    setError(false);
    try {
      await ide.setServers(chatId, selection, opened?.revision);
      setSelection(undefined);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        ref={opener}
        type="button"
        className="servers"
        id="chat-servers"
        aria-haspopup="dialog"
        disabled={!ready || (!targetImport && !servers.length)}
        onClick={() => {
          setError(false);
          setOpened({
            revision: targetImport ? revision : undefined,
            imported: targetImport?.revision,
          });
          setSelection(chat?.serverIds ?? []);
        }}
      >
        Серверы
      </button>
      {selection && (
        <Dialog
          title="Серверы"
          onClose={() => setSelection(undefined)}
          fallbackFocus={() => opener.current}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              apply().catch(() => setError(true));
            }}
          >
            {chat?.agent && (
              <p>
                Если набор серверов изменится, предыдущий контекст диагностики и его переписка
                станут недоступны.
              </p>
            )}
            {stale && <p role="status">Список изменился. Откройте выбор серверов заново.</p>}
            <fieldset disabled={saving || stale}>
              <legend>Доступные серверы</legend>
              {servers.map(({ id, label }, index) => (
                <label className="server-option" key={id}>
                  <input
                    type="checkbox"
                    data-dialog-autofocus={index === 0 ? "" : undefined}
                    checked={selection.includes(id)}
                    disabled={paused && !chat?.serverIds.includes(id)}
                    onChange={(event) =>
                      setSelection(
                        event.currentTarget.checked
                          ? [...selection, id]
                          : selection.filter((server) => server !== id),
                      )
                    }
                  />
                  {label}
                </label>
              ))}
            </fieldset>
            {error && <p role="alert">Не удалось изменить серверы чата.</p>}
            <button type="submit" disabled={saving || !ready || stale}>
              Применить
            </button>
          </form>
        </Dialog>
      )}
    </>
  );
}

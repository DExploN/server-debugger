import { useState, type FormEvent } from "react";
import { useChat, type ChatProps } from "../src/renderer/features/chat/store";
import { Dialog } from "../src/renderer/ui/Dialog";

const groups = [
  ["system", "Система", "Выполнять системную диагностику через sudo без запроса пароля."],
  ["docker", "Docker", "Выполнять команды Docker через sudo. Может измениться Docker-контекст."],
] as const;
const key = "server-debugger.mockup.sudo";

function savedSettings() {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function sudoEnabled(server: string, group: string) {
  return savedSettings().split(",").includes(server + ":" + group);
}

export function Servers({ chatId }: ChatProps) {
  const { chat, ready, servers } = useChat(chatId);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const close = () => setOpen(false);

  async function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    try {
      const settings = data.getAll("sudo").join(",");
      const selected = data.getAll("server").map(String);
      if (settings !== savedSettings()) localStorage.setItem(key, settings);
      if (selected.join(",") !== chat?.serverIds.join(",")) {
        await window.ide.setServers(chatId, selected);
      }
      close();
    } catch {
      setError(true);
    }
  }

  return (
    <>
      <button id="chat-servers" className="servers" aria-haspopup="dialog" disabled={!ready}
        onClick={() => { setError(false); setOpen(true); }}>
        Серверы
      </button>
      {open && (
        <Dialog title="Серверы" onClose={close}>
          <form className="server-settings" onSubmit={apply}>
            <table aria-label="Выбор серверов и настройки sudo">
              <thead>
                <tr><th>Текущий чат</th><th colSpan={2}>sudo · все чаты</th></tr>
                <tr><th>Сервер</th>{groups.map(([id, name, hint]) => (
                  <th key={id} title={hint}>{name}</th>
                ))}</tr>
              </thead>
              <tbody>
                {servers.map(({ id, label }, index) => (
                  <tr key={id}>
                    <td>
                      <label className="server-option">
                        <input type="checkbox" name="server" value={id}
                          data-dialog-autofocus={index === 0 ? "" : undefined}
                          defaultChecked={chat?.serverIds.includes(id)} />
                        {label}
                      </label>
                    </td>
                    {groups.map(([group, name, hint]) => (
                      <td key={group}>
                        <label title={hint}>
                          <input type="checkbox" name="sudo" value={id + ":" + group}
                            aria-label={label + ", sudo · " + name}
                            aria-description={hint} defaultChecked={sudoEnabled(id, group)} />
                        </label>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p>Настройки sudo сохраняются для всех чатов в этом браузере.</p>
            {error && <p role="alert">Не удалось сохранить настройки серверов.</p>}
            <footer>
              <button type="button" onClick={close}>Отмена</button>
              <button className="primary-action" type="submit">Применить</button>
            </footer>
          </form>
        </Dialog>
      )}
    </>
  );
}

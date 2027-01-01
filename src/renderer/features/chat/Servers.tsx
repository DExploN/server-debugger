import { useId, useRef, useState, type FormEvent } from "react";
import type { ServerSettings, ServerView } from "../../../contracts/session";
import { ide } from "../../platform/ide";
import { Dialog } from "../../ui/Dialog";
import { useChat, type ChatProps } from "./store";

const groups = [
  [
    "system",
    "Система",
    "Разрешить агенту выбирать sudo без пароля для системной диагностики во всех чатах.",
  ],
  [
    "docker",
    "Docker",
    "Разрешить агенту выбирать sudo без пароля для Docker во всех чатах. Может измениться Docker-контекст.",
  ],
] as const;

type Opened = Omit<ServerSettings, "chatId" | "sudo"> & {
  servers: readonly ServerView[];
};

export function Servers({ chatId }: ChatProps) {
  const { chat, ready, targetImport, revision } = useChat(chatId);
  const [opened, setOpened] = useState<Opened>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const hints = useId();
  const stale =
    ready &&
    opened !== undefined &&
    (opened.importRevision !== targetImport?.revision ||
      opened.serverIds.length !== chat?.serverIds.length ||
      opened.serverIds.some((id) => !chat?.serverIds.includes(id)) ||
      targetImport?.servers.some(
        ({ system, docker }, index) =>
          system !== opened.servers[index]?.system || docker !== opened.servers[index]?.docker,
      ));
  const paused = targetImport?.status !== "ready";

  function close() {
    if (!saving) setOpened(undefined);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!opened || !ready || saving || stale) return;
    const data = new FormData(event.currentTarget);
    const systems = new Set(data.getAll("system"));
    const dockers = new Set(data.getAll("docker"));
    const sudo = opened.servers
      .map(({ id }) => ({ id, system: systems.has(id), docker: dockers.has(id) }))
      .filter(
        ({ system, docker }, index) =>
          system !== opened.servers[index]?.system || docker !== opened.servers[index]?.docker,
      );
    setSaving(true);
    setError(false);
    ide
      .applyServers({
        chatId,
        revision: opened.revision,
        importRevision: opened.importRevision,
        serverIds: data.getAll("server").map(String),
        sudo,
      })
      .then(
        () => {
          setOpened(undefined);
          setSaving(false);
        },
        () => {
          setError(true);
          setSaving(false);
        },
      );
  }

  return (
    <>
      <button
        ref={opener}
        type="button"
        className="servers"
        id="chat-servers"
        aria-haspopup="dialog"
        disabled={!ready || !targetImport}
        onClick={() => {
          if (!chat || !targetImport || revision === undefined) return;
          setError(false);
          setOpened({
            revision,
            importRevision: targetImport.revision,
            servers: targetImport.servers,
            serverIds: chat.serverIds,
          });
        }}
      >
        Серверы
      </button>
      {opened && (
        <Dialog title="Серверы" onClose={close} fallbackFocus={() => opener.current}>
          <form className="server-settings" onSubmit={submit}>
            {stale && (
              <p role="status">Настройки изменились. Закройте окно и откройте «Серверы» заново.</p>
            )}
            {paused && <p>Импорт SSH недоступен. Можно снять выбор и выключить sudo.</p>}
            <fieldset disabled={saving || stale}>
              <div className="server-hints">
                <p className="profile-note">Настройки sudo сохраняются для всех чатов.</p>
                {groups.map(([group, , hint]) => (
                  <p key={group} id={hints + group} className={group + "-hint"}>
                    {hint}
                  </p>
                ))}
              </div>
              <table aria-label="Выбор серверов и настройки sudo">
                <colgroup>
                  <col />
                </colgroup>
                <colgroup span={2} />
                <thead>
                  <tr>
                    <th scope="colgroup">Текущий чат</th>
                    <th scope="colgroup" colSpan={2}>
                      sudo · все чаты
                    </th>
                  </tr>
                  <tr>
                    <th scope="col">Сервер</th>
                    {groups.map(([group, name]) => (
                      <th key={group} scope="col">
                        {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {opened.servers.map((server, index) => (
                    <tr key={server.id}>
                      <td>
                        <label className="server-option">
                          <input
                            type="checkbox"
                            name="server"
                            value={server.id}
                            data-dialog-autofocus={index === 0 ? "" : undefined}
                            defaultChecked={opened.serverIds.includes(server.id)}
                            disabled={paused && !opened.serverIds.includes(server.id)}
                          />
                          {server.label}
                        </label>
                      </td>
                      {groups.map(([group, name]) => (
                        <td key={group}>
                          <label className="server-option">
                            <input
                              type="checkbox"
                              name={group}
                              value={server.id}
                              aria-label={server.label + ", sudo · " + name}
                              aria-describedby={hints + group}
                              defaultChecked={server[group]}
                              disabled={paused && !server[group]}
                            />
                          </label>
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </fieldset>
            {error && (
              <p role="alert">
                Не удалось сохранить настройки серверов. Повторите применение или откройте «Серверы»
                заново, чтобы загрузить актуальные настройки.
              </p>
            )}
            <footer>
              <button type="button" onClick={close} disabled={saving}>
                Отмена
              </button>
              <button className="primary-action" type="submit" disabled={saving || !ready || stale}>
                Применить
              </button>
            </footer>
          </form>
        </Dialog>
      )}
    </>
  );
}

import { useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  dbEngines,
  isDbError,
  isDbLogin,
  type DbConnectionView,
  type DbEngine,
} from "../../../contracts/database";
import { ide } from "../../platform/ide";
import { Dialog } from "../../ui/Dialog";

const engineNames = {
  postgres: "PostgreSQL",
  mysql: "MySQL",
  mariadb: "MariaDB",
  clickhouse: "ClickHouse",
} satisfies Record<DbEngine, string>;

export function engineName(engine: string) {
  const known = dbEngines.find((name) => name === engine);
  return known ? engineNames[known] : engine;
}

export const dbErrorText = {
  AUTH: "База отклонила имя пользователя или пароль.",
  TUNNEL: "Не удалось открыть или сохранить SSH-туннель.",
  DB_UNREACHABLE: "Сервер базы недоступен через SSH.",
  PERMISSION: "Недостаточно прав в базе данных.",
  QUERY: "База отклонила запрос.",
  DENIED: "Подключение недоступно. Проверьте сервер, СУБД и имя базы.",
};

export function Login({
  request,
}: {
  request: {
    chatId: string;
    serverIds: readonly string[];
    onClose(this: void): void;
    onConnect(this: void, id: DbConnectionView["id"]): void;
  };
}) {
  const { chatId, serverIds, onClose, onConnect } = request;
  const [serverId, setServerId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const passwordInput = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLFormElement>(null);
  const busy = useRef(false);

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const secret = passwordInput.current;
    if (busy.current || !secret) return;
    const fields = new FormData(form);
    const input = {
      chatId,
      serverId,
      engine: fields.get("engine"),
      database: fields.get("database"),
      username: fields.get("username"),
      password: secret.value,
    };
    secret.value = "";
    if (!serverIds.includes(serverId) || !isDbLogin(input)) {
      setError("Проверьте поля подключения.");
      return;
    }
    busy.current = true;
    setPending(true);
    setError("");
    try {
      const id = await ide.connectDb(input);
      if (active.current === form) onConnect(id);
    } catch (failure) {
      if (active.current !== form) return;
      const code =
        failure && typeof failure === "object" && "message" in failure
          ? failure.message
          : undefined;
      setError(dbErrorText[isDbError(code) ? code : "DENIED"]);
      secret.focus();
    } finally {
      busy.current = false;
      if (active.current === form) setPending(false);
    }
  }

  return (
    <Dialog
      title="Подключение к базе данных"
      onClose={() => {
        if (passwordInput.current) passwordInput.current.value = "";
        onClose();
      }}
    >
      <form
        ref={active}
        className="sql-form"
        autoComplete="off"
        onSubmit={(event) => void connect(event).catch(() => setError(dbErrorText.DENIED))}
      >
        <label>
          Сервер
          <select
            data-dialog-autofocus
            required
            value={serverId}
            onChange={(event) => setServerId(event.target.value)}
          >
            <option value="">Выберите сервер</option>
            {serverIds.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </label>
        <label>
          СУБД
          <select name="engine" required>
            {dbEngines.map((engine) => (
              <option key={engine} value={engine}>
                {engineNames[engine]}
              </option>
            ))}
          </select>
        </label>
        <label>
          База данных <input name="database" required maxLength={256} />
        </label>
        <label>
          Пользователь <input name="username" required maxLength={256} />
        </label>
        <label>
          Пароль{" "}
          <input
            ref={passwordInput}
            type="password"
            autoComplete="new-password"
            required
            maxLength={4096}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button type="submit" disabled={pending || !serverIds.includes(serverId)}>
          Подключиться
        </button>
      </form>
    </Dialog>
  );
}

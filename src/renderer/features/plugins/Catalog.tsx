import { useEffect, useState } from "react";
import type { Draft, DraftSource, PluginCard } from "../../../contracts/development";
import { ide } from "../../platform/ide";

const titles: Readonly<Record<string, string>> = {
  "Nginx logs": "Журнал nginx",
  "Compare nginx configurations": "Сравнение конфигураций nginx",
  "PostgreSQL locks": "Блокировки PostgreSQL",
};

export function Catalog({ onOpen }: { onOpen(this: void, draft: Draft): void }) {
  const [cards, setCards] = useState<readonly PluginCard[]>();
  const [readError, setReadError] = useState(false);
  const [openError, setOpenError] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      void ide.listPlugins().then(
        (value) => {
          if (!active) return;
          setCards(value);
          setReadError(false);
          timer = setTimeout(refresh, 500);
        },
        () => {
          if (!active) return;
          setReadError(true);
          timer = setTimeout(refresh, 500);
        },
      );
    }
    refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  function open(source: DraftSource, resume = false) {
    setPending(true);
    setOpenError(false);
    const opening = source && resume ? ide.readDraft(source.id) : ide.editPlugin(source);
    void opening
      .then((draft) => {
        setPending(false);
        onOpen(draft);
      })
      .catch(() => {
        setPending(false);
        setOpenError(true);
      });
  }

  return (
    <div className="plugin-pane plugin-catalog">
      <div className="approval-actions">
        <button type="button" disabled={pending} onClick={() => open(null)}>
          Новый плагин
        </button>
      </div>
      {readError && <p role="status">Не удалось прочитать каталог.</p>}
      {openError && <p role="alert">Не удалось открыть черновик.</p>}
      {!cards && !readError && <p role="status">Загрузка каталога…</p>}
      {cards?.length === 0 && <p role="status">В каталоге пока нет утилит.</p>}
      <ul className="plugin-cards">
        {cards?.map(({ id, name, purpose, version, revision, status, draft }) => (
          <li key={id} className="approval-card">
            <h2>{Object.hasOwn(titles, name) ? titles[name] : name}</h2>
            {purpose !== id && <p>{purpose}</p>}
            {version && (
              <p>
                Версия {version} · редакция {revision}
              </p>
            )}
            {status === "building" && <p>Проверяется новая редакция.</p>}
            {status === "invalid" && <p>Новая редакция не прошла проверку комплекта или сборку.</p>}
            {status === "missing" && <p>Рабочая редакция недоступна.</p>}
            {draft && <p>Черновик</p>}
            <button
              type="button"
              disabled={pending || (!draft && !version)}
              onClick={() => open({ id }, draft)}
            >
              {draft ? "Продолжить" : "Редактировать"}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

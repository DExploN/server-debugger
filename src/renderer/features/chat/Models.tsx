import { useEffect, useId, useState, type ReactNode } from "react";
import type { ModelView } from "../../../contracts/session";
import { ide } from "../../platform/ide";
import { Dialog } from "../../ui/Dialog";

export function ModelCatalog({
  children,
  onRetry,
}: {
  children: (models: readonly ModelView[]) => ReactNode;
  onRetry?: () => void;
}) {
  const [result, setResult] = useState<readonly ModelView[] | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const requestId = crypto.randomUUID();
    let pending = true;
    void ide.listModels(requestId).then(
      (models) => {
        if (!pending) return;
        pending = false;
        setResult(models);
      },
      () => {
        if (!pending) return;
        pending = false;
        setResult(null);
      },
    );
    return () => {
      if (!pending) return;
      pending = false;
      void ide.cancelModels(requestId).catch(() => {});
    };
  }, [attempt]);
  return (
    <>
      {result === undefined && <p role="status">Загружается список моделей…</p>}
      {result !== undefined && !result?.length && (
        <>
          <p role="status">{result ? "Список моделей пуст." : "Не удалось загрузить модели."}</p>
          <button
            type="button"
            onClick={() => {
              onRetry?.();
              setResult(undefined);
              setAttempt(attempt + 1);
            }}
          >
            Повторить загрузку
          </button>
        </>
      )}
      {children(result ?? [])}
    </>
  );
}

export function NewChat({
  ready,
  onCreate,
  onClose,
  fallbackFocus,
}: {
  ready: boolean;
  onCreate: (model: string) => Promise<void>;
  onClose: () => void;
  fallbackFocus: () => HTMLElement | null;
}) {
  const name = useId();
  const [choice, setChoice] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  return (
    <Dialog title="Новый чат" onClose={() => !pending && onClose()} fallbackFocus={fallbackFocus}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const model = new FormData(event.currentTarget).get(name);
          if (!ready || pending || typeof model !== "string") return;
          setPending(true);
          setError(false);
          void onCreate(model).catch(() => {
            setError(true);
            setPending(false);
          });
        }}
      >
        <ModelCatalog>
          {(models) => {
            const selected = choice ?? models.find(({ isDefault }) => isDefault)?.id;
            return (
              <>
                {models.length > 0 && (
                  <fieldset className="model-options" disabled={pending}>
                    <legend>Модель для диагностики</legend>
                    {models.map(({ id, displayName }) => (
                      <label key={id} className="model-option">
                        <input
                          type="radio"
                          name={name}
                          value={id}
                          checked={selected === id}
                          onChange={() => setChoice(id)}
                        />
                        {displayName}
                      </label>
                    ))}
                  </fieldset>
                )}
                {error && <p role="alert">Не удалось создать чат.</p>}
                <div className="model-footer">
                  <button type="button" disabled={pending} onClick={onClose}>
                    Отмена
                  </button>
                  <button type="submit" disabled={!ready || pending || !selected}>
                    Создать чат
                  </button>
                </div>
              </>
            );
          }}
        </ModelCatalog>
      </form>
    </Dialog>
  );
}

import { useEffect, useState, type ReactNode } from "react";
import type { ModelView } from "../../../contracts/session";
import { ide } from "../../platform/ide";

export function ModelCatalog({
  children,
  onRetry,
}: {
  children: (models: readonly ModelView[]) => ReactNode;
  onRetry: () => void;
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
              onRetry();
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

import { useEffect, useState, type ReactNode } from "react";
import type { ModelView } from "../../../contracts/session";
import { diagnosticMessage, ide } from "../../platform/ide";

export function ModelCatalog({
  children,
  onRetry,
}: {
  children: (models: readonly ModelView[]) => ReactNode;
  onRetry: () => void;
}) {
  const [result, setResult] = useState<readonly ModelView[] | null>();
  const [reason, setReason] = useState<string>();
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
      (error: unknown) => {
        if (!pending) return;
        pending = false;
        setReason(diagnosticMessage(error));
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
          <p role="status">
            {result ? "Список моделей пуст." : (reason ?? "Не удалось загрузить модели.")}
          </p>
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

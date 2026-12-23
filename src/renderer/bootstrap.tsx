import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { SessionView, TargetRegistryReason } from "../contracts/session";
import { ide } from "./platform/ide";
import { Shell } from "./workbench/Shell";

const registryMessages: Record<TargetRegistryReason, string> = {
  "missing-profile-files": "В профиле SSH отсутствуют необходимые файлы.",
  "invalid-profile": "Не удалось загрузить профиль SSH. Проверьте настройки и права доступа.",
  "empty-list": "В профиле SSH нет серверов.",
};

function Desktop() {
  const [session, setSession] = useState<SessionView>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let reading = false;
    let invalidated = false;

    async function readSession() {
      if (reading) {
        invalidated = true;
        return;
      }

      reading = true;
      do {
        invalidated = false;
        try {
          const next = await ide.snapshot();
          if (active && !invalidated) {
            setSession(next);
            setFailed(false);
          }
        } catch {
          if (active && !invalidated) setFailed(true);
        }
      } while (active && invalidated);
      reading = false;
    }

    function refresh() {
      readSession().catch(() => {
        if (active) setFailed(true);
      });
    }

    const unsubscribe = ide.onChange(refresh);
    refresh();
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  let status: string | undefined;
  if (failed) status = "Не удалось прочитать сессию.";
  else if (session?.targetRegistryReason) status = registryMessages[session.targetRegistryReason];
  return <Shell session={session} status={status} />;
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");

createRoot(root).render(<Desktop />);

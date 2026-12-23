import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { TargetRegistryReason } from "../contracts/session";
import { ide } from "./platform/ide";

const registryMessages: Record<TargetRegistryReason, string> = {
  "missing-profile-files": "The SSH profile is missing required files.",
  "invalid-profile": "The SSH profile could not be loaded. Check its settings and permissions.",
  "empty-list": "The SSH profile lists no servers.",
};

function Desktop() {
  const [status, setStatus] = useState<string>();
  useEffect(() => {
    let active = true;
    ide
      .snapshot()
      .then(({ targetRegistryReason }) => {
        if (active && targetRegistryReason) setStatus(registryMessages[targetRegistryReason]);
      })
      .catch(() => {
        if (active) setStatus("Unable to read the session.");
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <>
      <h1>Server Debugger</h1>
      {status && <p role="status">{status}</p>}
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");

createRoot(root).render(<Desktop />);

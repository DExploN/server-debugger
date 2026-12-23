import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ide } from "./platform/ide";

function Desktop() {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    ide.snapshot().catch(() => {
      if (active) setFailed(true);
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <>
      <h1>Server Debugger</h1>
      {failed && <p role="status">Unable to read the session.</p>}
    </>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");

createRoot(root).render(<Desktop />);

import { createRoot } from "react-dom/client";

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");

createRoot(root).render(<h1>Server Debugger</h1>);

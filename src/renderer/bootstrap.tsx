import { createRoot } from "react-dom/client";
import { Shell } from "./workbench/Shell";

const root = document.getElementById("root");
if (!root) throw new Error("Missing renderer root");

createRoot(root).render(<Shell />);

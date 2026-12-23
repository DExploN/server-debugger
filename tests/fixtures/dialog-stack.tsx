import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Dialog } from "../../src/renderer/ui/Dialog";

function DialogStack() {
  const [nested, setNested] = useState(false);
  const [opener, setOpener] = useState(true);
  const [open, setOpen] = useState(true);

  return open ? (
    <Dialog title="Нижний диалог" onClose={() => setOpen(false)}>
      <input data-dialog-autofocus aria-label="Нижнее поле" />
      {opener && <button onClick={() => setNested(true)}>Открыть верхний</button>}
      {nested && (
        <Dialog title="Верхний диалог" onClose={() => setNested(false)}>
          <button onClick={() => setOpener(false)}>Удалить инициатор</button>
        </Dialog>
      )}
    </Dialog>
  ) : null;
}

const host = document.createElement("div");
document.body.append(host);
createRoot(host).render(<DialogStack />);

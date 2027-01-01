import { demo } from "./demo";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { ChatStoreContext, createChatStore } from "../src/renderer/features/chat/public";
import { Workbench } from "../src/renderer/workbench/Shell";

const store = createChatStore();
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const scenarios = document.getElementById("scenarios") as HTMLDialogElement;
const selected = () => document.getElementById("messages")?.dataset.chatId;
const restored = demo.restore();
if (restored) {
  let loaded = false;
  store.subscribe(() => {
    if (loaded || !store.getSnapshot().ready) return;
    loaded = true;
    for (const [id, text] of restored.drafts) store.setDraft(id, text);
  });
}

createRoot(document.getElementById("root")!).render(
  h(
    ChatStoreContext.Provider,
    { value: store },
    h(Workbench, {
      initialChatId: restored?.selected,
      initiallyCollapsed: demo.initiallyCollapsed,
    }),
  ),
);

function save() {
  const drafts = Array.from(store.getSnapshot().drafts, ([id, draft]): [string, string] => [
    id,
    draft.text,
  ]);
  demo.save(selected(), drafts);
}
addEventListener("pagehide", save);
button("restart").onclick = () => {
  removeEventListener("pagehide", save);
  demo.reset();
  location.reload();
};
button("quit").onclick = () => demo.close(null);
button("events").onclick = () => {
  const chat = demo.chats.get(selected() ?? "");
  const state = chat?.queue.snapshot();
  for (const [id, action] of Object.entries(demo.actions)) {
    const control = button(id);
    control.disabled =
      !chat?.serverIds.length || chat.check.status !== "ready" || !!state?.stopping;
    control.onclick = () => {
      if (chat) action(chat);
    };
  }
  button("hold").textContent = chat?.hold ? "Снять задержку" : "Задержать подтверждение";
  button("confirm").disabled ||= !state?.attempt;
  button("ask").disabled ||= !!state?.entries.length;
  button("finish").disabled ||= !state?.turn && !state?.attempt;
  scenarios.showModal();
};

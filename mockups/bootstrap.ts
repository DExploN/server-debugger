import { demo } from "./demo";
import { createElement as h, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createPortal, flushSync } from "react-dom";
import { ChatStoreContext, createChatStore, SelfCheck, Servers } from "../src/renderer/features/chat/public";
import { Terminal, type TerminalView } from "../src/renderer/features/terminal/public";
import { Prompt } from "../src/renderer/features/approval/public";

const store = createChatStore();
const element = (id: string) => document.getElementById(id)!;
const root = createRoot(element("root"));
const panel = element("chat-panel");
const views = new Map<string, TerminalView>();

function display(id?: string, busy = false) {
  const chat = id ? demo.chats.get(id) : undefined;
  if (!chat) {
    flushSync(() => root.render(null));
    element("diagnostics").prepend(panel);
    return;
  }
  const chatId = chat.id;
  const view = views.get(chatId) ?? {
    collapsed: chat !== demo.queueChat || window.innerWidth < 1100,
    positions: new Map(),
    seen: new Map(),
  };
  const remember = (update: Partial<TerminalView>) => {
    views.set(chatId, { ...(views.get(chatId) ?? view), ...update });
  };
  const content = (toggle: ReactNode) => [
    h("div", { key: "slot", className: "chat-slot", ref: mount }),
    createPortal(toggle, element("terminalButton")),
    createPortal(h(SelfCheck, { chatId, busy }), element("check-slot")),
    createPortal(h(Servers, { chatId }), element("servers")),
    createPortal(
      chat.prompts.map((prompt) =>
        h(Prompt, {
          key: prompt.id,
          prompt,
          fallbackFocus: () => element("draft").focus(),
        }),
      ),
      element("prompts"),
    ),
  ];
  flushSync(() =>
    root.render(
      h(
        ChatStoreContext.Provider,
        { value: store },
        h(Terminal, {
          key: chatId,
          chat: { sessionId: "mockup", chatId },
          view,
          remember,
          children: content,
        }),
      ),
    ),
  );
}

function mount(slot: HTMLDivElement | null) {
  if (slot) slot.append(panel);
}

Object.assign(window, {
  demo: {
    ...demo,
    display,
    close(id: string) {
      views.delete(id);
      return window.ide.closeChat(id);
    },
  },
});

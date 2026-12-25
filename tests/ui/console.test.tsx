import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { ContainerLogView } from "../../src/contracts/session";
import { Console } from "../../src/renderer/features/console/Console";
import { archiveEntries } from "../fixtures/archive";

test("console drops revoked diagnostic output and discards an obsolete read", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const listeners = new Set<() => void>();
  const value = {
    command: "approved-command",
    stdout: "session-output",
    stderr: "",
    error: "",
    truncated: false,
  };
  const readContainerLog = vi.fn<() => Promise<ContainerLogView>>().mockResolvedValueOnce(value);
  vi.stubGlobal("ide", {
    auditEntries: () => Promise.resolve(archiveEntries("live").slice(0, 1)),
    readContainerLog,
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  const change = () => {
    for (const listener of listeners) listener();
  };
  try {
    await act(async () => root.render(<Console onClose={() => {}} />));
    const expand = [...document.body.querySelectorAll("button")].find(
      (button) => button.textContent === "Показать вывод",
    );
    expect(expand).toBeDefined();
    await act(async () => expand?.click());
    expect(document.body.textContent).toContain(value.stdout);
    expect(document.body.textContent).toContain(value.command);

    const late = Promise.withResolvers<ContainerLogView>();
    readContainerLog
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ stdout: "private-container-output", stderr: "", truncated: false });
    await act(async () => change());
    expect(document.body.textContent).not.toContain(value.stdout);
    await act(async () => change());
    expect(document.body.textContent).toContain("Вывод недоступен.");
    await act(async () => late.resolve(value));
    expect(document.body.textContent).not.toContain(value.stdout);
    expect(document.body.textContent).not.toContain(value.command);
    expect(document.body.textContent).not.toContain("private-container-output");
  } finally {
    act(() => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});

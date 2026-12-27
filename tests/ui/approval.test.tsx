import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { CommandPrompt, WorkbenchPrompt } from "../../src/contracts/approval";
import { Prompt } from "../../src/renderer/features/approval/Prompt";

const riskText =
  "Не удалось проверить все действия скрипта. Он может изменить данные или обратиться к ресурсам, закрытым для этого чата. Подтверждение разрешит один запуск.";

test("three different decisions", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const decideContainer = vi.fn(async () => {});
  const decideTemplate = vi.fn(async () => {});
  const replyPrompt = vi.fn(async () => {});
  const replyFields = vi.fn(async () => {});
  vi.stubGlobal("ide", { decideContainer, decideTemplate, replyPrompt, replyFields });
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  const render = (prompt: WorkbenchPrompt, disabled = false) => {
    act(() => root.render(<Prompt key={prompt.id} prompt={prompt} disabled={disabled} />));
  };
  const click = (label: string) => {
    const button = [...mount.querySelectorAll("button")].find((item) => item.textContent === label);
    if (!button) throw new Error(`Missing button ${label}`);
    act(() => {
      button.click();
      button.click();
    });
  };
  const container: WorkbenchPrompt = {
    kind: "container",
    id: "container-a",
    serverId: "stage",
    containerId: "a".repeat(64),
    containerName: "nginx",
    reason: "Чтение журнала",
  };
  const command: CommandPrompt = {
    kind: "command",
    id: "restart",
    targetIds: ["stage"],
    containerId: container.containerId,
    text: `/usr/bin/docker --host=unix:///var/run/docker.sock container restart -- ${container.containerId}`,
    stdin: null,
    purpose: "Перезапустить указанный экземпляр",
    effect: "write",
    warning: "",
    edited: false,
    editable: false,
    templateId: "",
    arguments: [],
  };
  try {
    render(container);
    click("Отклонить");
    render({ ...container, id: "container-b" });
    click("Разрешить доступ");
    expect(decideContainer.mock.calls).toEqual([
      ["container-a", false],
      ["container-b", true],
    ]);
    expect(replyPrompt).not.toHaveBeenCalled();
    expect(decideTemplate).not.toHaveBeenCalled();

    const template: CommandPrompt = {
      ...command,
      kind: "template",
      id: "read",
      templateId: "template-read",
      effect: "read",
      text: "/usr/bin/tail -n 5 -- /fixture",
      arguments: [
        "Исполняемый файл /usr/bin/tail",
        "Постоянный аргумент -n",
        "count = 5 (от 1 до 10)",
      ],
    };
    render(template);
    expect(mount.textContent).toContain("count = 5 (от 1 до 10)");
    click("Выполнить один раз");
    expect(replyPrompt).toHaveBeenCalledExactlyOnceWith("read", { kind: "allow" });
    expect(decideTemplate).not.toHaveBeenCalled();

    render({ ...template, id: "read-2" });
    click("Разрешить шаблон чтения");
    expect(decideTemplate).toHaveBeenCalledExactlyOnceWith("template-read", true);

    render(command);
    click("Отмена");
    const script = {
      ...command,
      containerId: "",
      text: "hostname",
      warning: riskText,
      editable: true,
      agentSshExec: true as const,
      sshExec: { target: "stage", targets: ["stage", "prod"], details: "hostname показывает имя." },
    };
    render({ ...script, id: "script-1" });
    expect(mount.querySelector("[role=alert]")?.textContent).toBe(riskText);
    click("Выполнить");
    render({ ...script, id: "script-2" });
    expect(mount.querySelector("[role=alert]")?.textContent).toBe(riskText);
    const edit = mount.querySelector("textarea");
    act(() => {
      edit?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(replyPrompt.mock.calls).toHaveLength(3);
    click("Отклонить команду");
    render({ ...script, id: "stale" }, true);
    click("Выполнить");
    expect(replyPrompt.mock.calls).toEqual([
      ["read", { kind: "allow" }],
      ["restart", { kind: "deny" }],
      ["script-1", { kind: "allow" }],
      ["script-2", { kind: "decline" }],
    ]);

    expect(mount.querySelector("select")?.value).toBe("stage");
    expect(mount.querySelector('[aria-label="Пояснения к командам"]')?.textContent).toBe(
      script.sshExec.details,
    );

    render({
      kind: "fields",
      id: "form",
      schema: {
        title: "Параметры",
        fields: [
          { id: "sample", label: "Образец", type: "text", privacy: "public", required: true },
        ],
      },
    });
    expect([...mount.querySelectorAll("input")].map(({ name }) => name)).toEqual(["sample"]);
    click("Отмена");
    expect(replyFields).toHaveBeenCalledExactlyOnceWith("form", null);
  } finally {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});

test("a rejected reply allows correction or cancellation while the form lives", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const replyFields = vi
    .fn()
    .mockRejectedValueOnce(new Error("DENIED"))
    .mockResolvedValue(undefined);
  vi.stubGlobal("ide", { replyFields });
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  try {
    act(() =>
      root.render(
        <Prompt
          prompt={{
            kind: "fields",
            id: "retry-form",
            schema: {
              title: "Параметры",
              fields: [
                { id: "sample", label: "Образец", type: "text", privacy: "public", required: true },
              ],
            },
          }}
        />,
      ),
    );
    const input = mount.querySelector("input");
    const form = mount.querySelector("form");
    const cancel = mount.querySelector<HTMLButtonElement>('button[type="button"]');
    if (!input || !form || !cancel) throw new Error("Missing form");
    input.value = "проверка";
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(mount.querySelector("[role=alert]")?.textContent).toBe("Решение отклонено.");
    expect(input.value).toBe("проверка");
    await act(async () => {
      cancel.click();
      await Promise.resolve();
    });
    expect(replyFields.mock.calls).toEqual([
      ["retry-form", { values: { sample: "проверка" } }],
      ["retry-form", null],
    ]);
  } finally {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});

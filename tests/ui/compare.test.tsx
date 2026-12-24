import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { Compare } from "../../src/renderer/features/files/public";
import type { DiffView } from "../../src/contracts/files";

test("the visible arrow is the write destination", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const from = { serverId: "prod-web", path: "/etc/nginx/nginx.conf" };
  const to = { serverId: "stage-web", path: "/etc/nginx/nginx.conf" };
  const proposal = { id: "proposal", revision: 0, from, to, result: null };
  const servers = [from, to].map(({ serverId }) => ({ id: serverId, label: serverId }));
  const old = Promise.withResolvers<{ kind: "equal"; from: typeof from; to: typeof to }>();
  const equal = { kind: "equal", from: to, to: from } as const;
  const different = {
    kind: "different",
    id: "fresh",
    from: to,
    to: from,
    lines: ["− proxy_read_timeout 30s;", "+ proxy_read_timeout 60s;"],
  } as const;
  const compareFiles = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(equal);
  const changePair = vi.fn(async () => {});
  const requestCopy = vi.fn().mockResolvedValueOnce("denied").mockResolvedValueOnce("ok");
  vi.stubGlobal("ide", { changePair, compareFiles, requestCopy });
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  const snapshot = (result: DiffView | null) =>
    act(async () =>
      root.render(
        <Compare
          proposal={{
            ...proposal,
            ...(result && result.kind !== "unavailable" && { from: result.from, to: result.to }),
            result,
          }}
          servers={servers}
        />,
      ),
    );
  const click = async (label: string) => {
    const button = [...mount.querySelectorAll("button")].find((item) => item.textContent === label);
    if (!button) throw new Error(`Missing button ${label}`);
    await act(async () => button.click());
  };
  const copy = "Копировать stage-web → prod-web";
  try {
    await snapshot(null);
    await click("Сравнить");
    await click("Поменять направление");
    expect(changePair).toHaveBeenLastCalledWith(proposal.id, to, from);
    expect([...mount.querySelectorAll("select")].map((node) => node.value)).toEqual([
      "stage-web",
      "prod-web",
    ]);
    await click("Сравнить");
    await snapshot(equal);
    expect(mount.textContent).toContain("Файлы совпадают");
    expect(mount.textContent).not.toContain(copy);
    await click("Сравнить");
    await snapshot(different);
    await act(async () => old.resolve({ kind: "equal", from, to }));
    expect(mount.querySelector("pre")?.textContent.split("\n")).toEqual([
      "− proxy_read_timeout 30s;",
      "+ proxy_read_timeout 60s;",
    ]);
    await click(copy);
    expect(requestCopy).toHaveBeenLastCalledWith("fresh");
    expect(mount.textContent).not.toContain(copy);
    await click("Сравнить");
    await snapshot({ ...different, id: "newest" });
    await click(copy);
    expect(requestCopy).toHaveBeenLastCalledWith("newest");
  } finally {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});

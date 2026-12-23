import { app } from "electron";
import { initialSessionView } from "../contracts/session";
import { registerIpc } from "./ipc";
import { openWindow, prepareDesktop } from "./window";

async function startDesktop() {
  prepareDesktop();
  await app.whenReady();
  const win = openWindow();
  try {
    const dispose = registerIpc({
      webContents: win.webContents,
      readSession: async () => initialSessionView,
      onSessionChange: () => () => {},
    });
    win.once("closed", dispose);
    await win.loadURL("app://ide/index.html");
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

app.once("window-all-closed", () => app.quit());
startDesktop().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});

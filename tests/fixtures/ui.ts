import type { SessionView } from "../../src/contracts/session";

export const emptySession: SessionView = { sessionId: "local", revision: 0, chats: [] };

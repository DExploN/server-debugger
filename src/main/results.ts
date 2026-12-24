import type { createAgentSessions } from "../application/agent/session";
import type { createResults } from "../application/results";
import type { Session } from "../application/session";
import type { PageQuery, ResultSelection } from "../contracts/results";
import type { createWorkbenchApproval } from "./approval";

export function createResultActions(
  session: Session,
  results: ReturnType<typeof createResults>,
  approval: ReturnType<typeof createWorkbenchApproval>,
  agent: Pick<ReturnType<typeof createAgentSessions>, "sendSelection">,
) {
  return {
    listResults(chatId: string) {
      const scope = session.scope(chatId);
      return [...approval.sqlResults(scope)]
        .filter(({ id }) => results.reference(scope, id))
        .map(({ agentData: _data, ...summary }) => summary);
    },
    readResultPage(chatId: string, id: string, query: PageQuery) {
      const scope = session.scope(chatId);
      const { audience, search, offset, limit } = query;
      if (audience === "agent") {
        const data = [...approval.sqlResults(scope)].find((result) => result.id === id)?.agentData;
        if (!data) return;
        const headings = results.read(scope, id, {
          kind: "operator",
          columnIds: data.columnIds,
          limit: 1,
        });
        if (headings.kind !== "page") return;
        const found = data.rows
          .map((cells, rowId) => ({ id: rowId, cells }))
          .filter(({ cells }) => !search || cells.some((cell) => cell.includes(search)));
        if (!results.reference(scope, id)) return;
        return {
          kind: "page" as const,
          columns: headings.columns,
          rows: found.slice(offset, offset + limit),
          matches: found.length,
          truncated: data.truncated,
        };
      }
      const page = results.read(scope, id, { kind: "operator", search, offset, limit });
      if (page.kind === "page") return page;
    },
    previewCells(id: string, pick: ResultSelection, owner: object) {
      const scope = results.operatorScope(id);
      if (!scope) return;
      const preview = results.preview(scope, id, pick, owner);
      if (preview.kind === "preview") return preview;
    },
    discardPreview: results.discardPreview,
    discardPreviews: results.discardPreviews,
    async shareCells(id: string, note: string, owner: object, authorized: () => boolean) {
      const scope = results.previewScope(id, owner);
      if (!scope || !authorized()) return false;
      const disclosure = results.release(scope, id, note, owner);
      if (disclosure.kind !== "disclosure") return false;
      await agent.sendSelection(
        scope,
        disclosure,
        () => authorized() && results.selectionCurrent(scope, id),
      );
      return true;
    },
  };
}

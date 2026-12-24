import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createSession } from "../../src/application/session";
import { templateKey } from "../../src/application/templates";
import type { Action, Plan, Template } from "../../src/domain/action";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openTemplateGrants } from "../../src/host/storage/template-grants";
import { prod, stage, targets } from "../fixtures/session";

test("template approval is independent", async () => {
  const privateDir = await mkdtemp(join(tmpdir(), "server-debugger-policy-"));
  const grantsFile = join(privateDir, "template-grants.json");
  const session = createSession(targets);
  const chat = session.openChat("Policy test");
  session.setServers(chat, [stage.id, prod.id]);

  try {
    const registry = await openTemplateGrants(grantsFile);
    const input = join(privateDir, "access.log");
    await writeFile(input, "fixture log entry\n");
    const output = "/fixture/logs/extract.log";
    const closed = "/closed";
    const template = {
      utilityId: "tail-log",
      executable: "/usr/bin/tail",
      description: "Read the latest log lines",
      args: [
        "-n",
        { parameter: "lines", type: "integer", min: 1, max: 50 },
        "--",
        { parameter: "path", type: "path" },
      ],
      effect: "read",
    } as const satisfies Template;
    const renamed = { ...template, description: "Read the end of the log" };
    const widened = {
      ...template,
      args: [
        template.args[0],
        { ...template.args[1], max: 51 },
        template.args[2],
        template.args[3],
      ],
    } as const satisfies Template;
    const resource = <Access extends "read" | "write">(path: string, access: Access) => ({
      kind: "file" as const,
      targetId: stage.id,
      path,
      access,
    });
    const source = resource(input, "read");
    const destination = resource(output, "write");
    const closedDestination = resource(closed, "write");
    const reading = {
      kind: "ssh",
      targetIds: [stage.id],
      resources: [source],
      command: { kind: "template", template, parameters: { lines: 50, path: input } },
    } as const satisfies Action;
    const facts = {
      targetIds: new Set([stage.id]),
      grants: {
        serverIds: new Set([stage.id]),
        containerDecisions: new Map([[stage.id, new Map([["nginx", true]])]]),
      },
      resourceAccess: (item) => (item.kind === "file" && item.path === closed ? "deny" : "allow"),
      isTemplateAllowed: (key) => registry.has(key),
    } satisfies Facts;
    const plan = (action: Action, effect: Plan["effect"] = "read", callId = "call-1"): Plan => ({
      scope: session.scope(chat),
      callId,
      utilityVersion: "1",
      action,
      effect,
      delivery: "private",
    });
    const proposed = { ...plan(reading), action: reading };
    const initial = evaluate(proposed, facts);
    const oneShot = new Set<Plan>();
    const executeOnce = async (candidate: typeof proposed) => {
      if (evaluate(candidate, facts) !== "confirm" || !oneShot.delete(candidate)) return;
      return readFile(candidate.action.command.parameters.path, "utf8");
    };
    expect(initial).toBe("confirm");
    expect(await executeOnce(proposed)).toBeUndefined();
    oneShot.add(proposed);
    expect(await executeOnce(proposed)).toBe("fixture log entry\n");
    expect(await executeOnce(proposed)).toBeUndefined();
    const once = evaluate(plan(reading, "read", "call-2"), facts);
    const afterOnce = await openTemplateGrants(grantsFile);
    const review = registry.review(template);
    expect(registry.has(review.key)).toBe(false);
    expect(
      evaluate(plan(reading), { ...facts, isTemplateAllowed: (key) => afterOnce.has(key) }),
    ).toBe("confirm");

    const widenedKey = templateKey(widened);
    expect(() => review.allowTemplate(widenedKey)).toThrow();
    expect(registry.has(review.key)).toBe(false);
    expect(registry.has(widenedKey)).toBe(false);
    review.allowTemplate(review.key);
    const withTemplate = (value: Template) => ({
      ...reading,
      command: { ...reading.command, template: value },
    });
    const allowed = evaluate(plan(reading), facts);
    expect([
      initial,
      once,
      allowed,
      evaluate(plan(withTemplate(renamed)), facts),
      evaluate(plan(withTemplate(widened)), facts),
    ]).toEqual(["confirm", "confirm", "auto", "auto", "confirm"]);

    const readFileAt = (path: string) => ({
      ...reading,
      resources: [resource(path, "read")],
      command: { ...reading.command, parameters: { lines: 50, path } },
    });
    const badArgs = {
      ...reading,
      command: { ...reading.command, parameters: { lines: 51, path: input } },
    };
    const badKey = {
      ...reading,
      command: { ...reading.command, parameters: { lines: 50, path: input, follow: true } },
    };
    const textCommand = (text: string) => ({
      ...reading,
      resources: [],
      command: { kind: "text" as const, text },
    });
    expect(evaluate(plan(textCommand(`/usr/bin/tail -n 50 -- ${input}`)), facts)).toBe("warnOnce");
    const unknownTarget = "not-in-inventory";
    expect(
      evaluate(plan({ ...textCommand("/fixture/bin/report"), targetIds: [unknownTarget] }), {
        ...facts,
        grants: { ...facts.grants, serverIds: new Set([stage.id, unknownTarget]) },
      }),
    ).toBe("deny");
    expect([
      evaluate(plan(readFileAt(closed)), facts),
      evaluate(plan(badArgs), facts),
      evaluate(plan(badKey), facts),
    ]).toEqual(["deny", "deny", "deny"]);
    for (const text of ["other-client", "clickhouse-client", "true | /usr/bin/psql"]) {
      expect(evaluate(plan(textCommand(text), "unknown"), facts), text).toBe("warnOnce");
    }

    for (const executable of ["/usr/bin/other-client", "/usr/bin/psql"]) {
      const action = {
        ...reading,
        resources: [],
        command: {
          kind: "template" as const,
          template: { ...template, utilityId: "client-fixture", executable, args: [] },
          parameters: {},
        },
      };
      expect(evaluate(plan(action, "unknown"), facts), executable).toBe("warnOnce");
    }
    expect(evaluate(plan(textCommand(`psql | cat ${closed}`), "unknown"), facts)).toBe("deny");

    const touch = {
      ...reading,
      command: {
        kind: "template",
        template: {
          utilityId: "touch-log",
          executable: "/usr/bin/touch",
          description: "Update log timestamps",
          args: ["--", template.args[3]],
          effect: "write",
        },
        parameters: { path: input },
      },
    } as const satisfies Action;
    expect(evaluate(plan(touch, "write"), facts)).toBe("deny");
    expect(
      evaluate(plan({ ...touch, resources: [resource(input, "write")] }, "write"), facts),
    ).toBe("confirm");

    const redirected = (mode: ">" | ">>", target: typeof destination) => ({
      ...reading,
      resources: [source, target],
      redirect: { mode, destination: target },
    });
    const deniedRedirect = redirected(">", closedDestination);
    const multiTarget = {
      ...redirected(">", destination),
      targetIds: [stage.id, prod.id],
      resources: [source, { ...source, targetId: prod.id }, destination],
    };
    const bothTargets = new Set(multiTarget.targetIds);
    const multiTargetFacts = {
      ...facts,
      targetIds: bothTargets,
      grants: { ...facts.grants, serverIds: bothTargets },
    } satisfies Facts;
    const bothDestinations = {
      ...multiTarget,
      resources: [...multiTarget.resources, { ...destination, targetId: prod.id }],
    };
    expect(evaluate(plan(multiTarget, "write"), multiTargetFacts)).toBe("deny");
    expect(
      evaluate(plan(bothDestinations, "write"), {
        ...multiTargetFacts,
        resourceAccess: (item) =>
          item.kind === "file" && item.targetId === prod.id && item.access === "write"
            ? "unknown"
            : "allow",
      }),
    ).toBe("deny");
    expect(evaluate(plan(bothDestinations, "write"), multiTargetFacts)).toBe("confirm");
    const missingDestination = { ...reading, redirect: { mode: ">" } } as const;
    expect(evaluate(plan(missingDestination, "write"), facts)).toBe("clarify");

    const deniedContainer = { ...reading, containerId: "blocked" };
    expect(
      evaluate(
        plan({
          kind: "chain",
          targetIds: reading.targetIds,
          resources: reading.resources,
          steps: [
            missingDestination,
            {
              kind: "chain",
              targetIds: reading.targetIds,
              resources: [source],
              steps: [deniedContainer],
            },
          ],
        }),
        {
          ...facts,
          grants: {
            ...facts.grants,
            containerDecisions: new Map([[stage.id, new Map([["blocked", false]])]]),
          },
        },
      ),
    ).toBe("deny");
    const nested = {
      kind: "chain",
      targetIds: [stage.id],
      resources: [source, closedDestination],
      steps: [
        reading,
        {
          kind: "chain",
          targetIds: [stage.id],
          resources: [source, closedDestination],
          steps: [reading, deniedRedirect],
        },
      ],
    } as const satisfies Action;
    expect([
      allowed,
      evaluate(plan(redirected(">", destination)), facts),
      evaluate(plan(redirected(">>", destination)), facts),
      evaluate(plan(deniedRedirect), facts),
      evaluate(plan(nested), facts),
    ]).toEqual(["auto", "confirm", "confirm", "deny", "deny"]);

    const select = {
      kind: "sql",
      targetIds: [stage.id],
      resources: [{ kind: "database", targetId: stage.id, connectionId: "fixture-db" }],
      connectionId: "fixture-db",
      text: "SELECT 1",
    } as const satisfies Action;
    const restart = {
      ...reading,
      containerId: "nginx",
      resources: [],
      command: {
        kind: "template",
        template: {
          utilityId: "restart-nginx",
          executable: "/usr/sbin/service",
          description: "Restart nginx in the selected container",
          args: ["nginx", "restart"],
          effect: "write",
        },
        parameters: {},
      },
    } as const satisfies Action;
    expect(evaluate(plan({ ...reading, containerId: "nginx" }), facts)).toBe("auto");

    const journalRead = {
      utilityId: "journal",
      executable: "/usr/bin/journalctl",
      description: "Read recent journal entries",
      args: ["--lines=50"],
      effect: "read",
    } as const satisfies Template;
    const changingMode = { ...journalRead, args: ["--vacuum-size=1G"] };
    const journal = (value: Template) => ({
      ...reading,
      resources: [],
      command: { kind: "template" as const, template: value, parameters: {} },
    });
    expect(
      evaluate(plan(journal(journalRead)), { ...facts, isTemplateAllowed: () => true }),
    ).not.toBe("auto");
    expect(
      evaluate(plan(journal(changingMode)), { ...facts, isTemplateAllowed: () => true }),
    ).not.toBe("auto");

    const closedResources = { ...facts, resourceAccess: () => "deny" } satisfies Facts;
    expect(evaluate(plan(reading), closedResources)).toBe("deny");
    expect(evaluate(plan(textCommand("/fixture/bin/report"), "unknown"), closedResources)).toBe(
      "warnOnce",
    );
    expect(evaluate(plan(select), facts)).toBe("confirm");
    expect(evaluate(plan(restart, "write"), facts)).toBe("confirm");
    const download = {
      kind: "sftp",
      source,
      targetIds: [stage.id],
      resources: [source],
    } as const satisfies Action;
    const upload = {
      ...download,
      destination,
      resources: [source, destination],
    } satisfies Action;
    expect(evaluate(plan(download), facts)).toBe("confirm");
    expect(evaluate(plan(download, "write"), facts)).toBe("deny");
    expect(evaluate(plan(upload), facts)).toBe("deny");
    expect(evaluate(plan(upload, "write"), facts)).toBe("confirm");

    const restored = await openTemplateGrants(grantsFile);
    const restoredFacts = {
      ...facts,
      isTemplateAllowed: (saved) => restored.has(saved),
    } satisfies Facts;
    expect([
      evaluate(plan(reading), restoredFacts),
      evaluate(plan(withTemplate(renamed)), restoredFacts),
      evaluate(plan(withTemplate(widened)), restoredFacts),
    ]).toEqual(["auto", "auto", "confirm"]);

    const saved = await readFile(grantsFile, "utf8");
    for (const corrupt of [saved.slice(0, Math.floor(saved.length / 2)), "null"]) {
      await writeFile(grantsFile, corrupt);
      const damaged = await openTemplateGrants(grantsFile);
      expect(
        evaluate(plan(reading), { ...facts, isTemplateAllowed: (value) => damaged.has(value) }),
      ).toBe("confirm");
    }
  } finally {
    await session.close();
    await rm(privateDir, { recursive: true, force: true });
  }
});

test("textual Docker commands cannot override a refusal on the target", () => {
  const session = createSession(targets);
  const chat = session.openChat("policy");
  session.setServers(chat, [stage.id, prod.id]);
  const container = "1".repeat(64);
  const facts: Facts = {
    targetIds: new Set([stage.id, prod.id]),
    grants: {
      serverIds: new Set([stage.id, prod.id]),
      containerDecisions: new Map([[stage.id, new Map([[container, false]])]]),
    },
    resourceAccess: () => "deny",
    isTemplateAllowed: () => false,
  };
  const plan = {
    scope: session.scope(chat),
    utilityVersion: "fixture",
    callId: "test",
    delivery: "private",
    effect: "unknown",
    action: {
      kind: "ssh",
      targetIds: [stage.id],
      resources: [],
      command: { kind: "text", text: `/usr/bin/docker container logs -- '${container}' | head` },
    },
  } satisfies Plan;
  expect(evaluate(plan, facts)).toBe("deny");
  expect(evaluate({ ...plan, action: { ...plan.action, targetIds: [prod.id] } }, facts)).toBe(
    "warnOnce",
  );
  for (const [text, verdict] of [
    [`docker cp ${container}:/var/log/nginx.log .`, "deny"],
    [`echo docker ${container}`, "warnOnce"],
  ] as const) {
    expect(
      evaluate({ ...plan, action: { ...plan.action, command: { kind: "text", text } } }, facts),
    ).toBe(verdict);
  }
});

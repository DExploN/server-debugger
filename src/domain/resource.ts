export type FileOp = "read" | "write" | "create" | "list";
export type ResourceAccess = "deny" | "unknown" | "allow";

type ResourceNamespace = {
  readonly kind: "host" | "container";
  readonly id: string;
};

export interface ResourceBoundary {
  readonly targetId: string;
  readonly namespace: ResourceNamespace;
  readonly root: string;
  readonly exclusions: readonly string[];
}

interface ResourceIdentity {
  readonly path: string;
  readonly id: string;
}

export interface ResourceProof {
  readonly boundary: ResourceBoundary;
  readonly path: string;
  readonly op: FileOp;
  readonly evidence?: {
    readonly targetId?: string;
    readonly namespace?: ResourceNamespace;
    readonly parent?: ResourceIdentity;
    readonly object?:
      | (ResourceIdentity & {
          readonly kind: "file" | "directory" | "other";
          readonly links?: number;
        })
      | null;
    readonly symlinks?: "none" | "present";
    readonly mount?: "same" | "crossed";
    // The executor vouches for this basis through the actual file operation.
    readonly basis?: "held" | "immutable";
  };
}

function absolutePath(path: string): boolean {
  return (
    path === "/" ||
    (path.startsWith("/") &&
      !path.includes("\0") &&
      path
        .slice(1)
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."))
  );
}

function within(path: string, root: string): boolean {
  return path === root || root === "/" || path.startsWith(`${root}/`);
}

export function resourceAccess(proof: ResourceProof, op: FileOp): ResourceAccess {
  const { boundary, path, evidence } = proof;
  const { targetId, namespace, root, exclusions } = boundary;
  if (
    proof.op !== op ||
    !absolutePath(path) ||
    !absolutePath(root) ||
    exclusions.some((entry) => !absolutePath(entry)) ||
    (path === root && op !== "list") ||
    !within(path, root) ||
    exclusions.some((entry) => within(path, entry))
  )
    return "deny";

  if (!evidence) return "unknown";
  const { targetId: actualTarget, namespace: actualNamespace, parent, object } = evidence;
  const parentPath = path.slice(0, path.lastIndexOf("/")) || "/";
  if (
    (actualTarget !== undefined && actualTarget !== targetId) ||
    (actualNamespace &&
      (actualNamespace.kind !== namespace.kind || actualNamespace.id !== namespace.id)) ||
    (parent && parent.path !== parentPath) ||
    (object && (object.path !== path || object.kind !== (op === "list" ? "directory" : "file"))) ||
    (op !== "list" && object?.links !== undefined && object.links !== 1) ||
    evidence.symlinks === "present" ||
    evidence.mount === "crossed" ||
    (op === "create" ? !!object : object === null)
  )
    return "deny";

  if (
    !targetId ||
    !namespace.id ||
    actualTarget === undefined ||
    !actualNamespace ||
    !parent?.id ||
    (op === "create" ? object !== null : !object?.id || (op !== "list" && object.links !== 1)) ||
    evidence.symlinks !== "none" ||
    evidence.mount !== "same" ||
    (evidence.basis !== "held" && evidence.basis !== "immutable")
  )
    return "unknown";

  return "allow";
}

export function permits(proof: ResourceProof, op: FileOp): boolean {
  return resourceAccess(proof, op) === "allow";
}

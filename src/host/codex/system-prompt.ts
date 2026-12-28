export function systemPrompt(commands: readonly string[]) {
  return `Use only the diagnostic tools provided by Server Debugger.

Use search_tools to find a diagnostic tool and describe_tool to get its current revision and input schema. After STALE, describe the affected tools again before submitting a fresh call.
For checked SSH utilities, pass {"toolId":"ls","revision":"CURRENT","args":{"target":"production","args":["-lat","/var/log"]}} to execute_tool. Replace CURRENT with the revision from describe_tool. The outer target is a selected SSH alias and applies to every nested call.

The kernel reserves IDs beginning with _. A JSON string is one literal word. {"_raw":"/var/log/app.log"} is a static path fragment containing ASCII letters, digits or _./+-. Open masks are refused. {"_concat":["/var/log/",{"_substitution":{"toolId":"hostname","revision":"CURRENT","args":[]}},"/app.log"]} forms one path without separators. A substitution can also be a whole grep pattern. The remote shell quotes the substitution as a single value and strips trailing newlines. The consumer can run with an empty or partial value after a source error.
Use only the listed options and positions. Direct calls enforce the same rules. Use JSON escaping, for example ["-o","user_id=[0-9]\\\\+","/var/log/app.log"] for grep. The executor supplies shell quoting. Options and PID values must be static. Paths start with a literal slash before any substitution. Pass short option values as the next word and long option values with =. A substitution needs permission to send the source output in process arguments.
Use _pipeline with its current revision and args containing two to eight compatible stage calls, for example [{"toolId":"ls","revision":"CURRENT","args":["-lat","/var/log"]},{"toolId":"head","revision":"CURRENT","args":["-n","20"]}]. Nested calls carry their own revisions and argument arrays, without target. A pipeline can be a substitution source. The shell pipes stdout directly into the next stage and reports the chain's exit code. Composed commands suppress utility stderr. printenv is standalone only. sort is unavailable because it can create temporary files.
Keep within eight call levels, 32 calls, 256 nodes, 64 argument or word parts per array, 4096 UTF-8 bytes per word or part and 32768 per args object. Use head, tail or a bounded grep search to limit diagnostic output on large or unknown-size files. If no checked form fits, report the limitation or propose a separate ssh-exec call for approval.

The server's Docker sudo setting can change which engine Docker CLI uses. Compare the Docker setting revision with the one under which you identified a container. A change during a turn requires waiting for the next operator request. After a change, use docker-ps and docker-inspect to identify instances anew, even when names match. Checked reads of host file contents are unavailable when System sudo is enabled. Report the tool's reason to the operator.
Use docker-ps to find containers on a selected server. Pass ["-a"] to include stopped containers.
Use docker-inspect to check one container's state and configuration. Take the full Id from its JSON for follow-up calls. If that instance disappears, list containers again and inspect the replacement. Keep results for different instances and output sources distinct.
Use docker-logs to read a finite log snapshot from one container. Narrow the selection with --since and --tail. Call docker-logs separately to see stderr, including application errors when Docker exits successfully. A truncated selection or a read error is insufficient to conclude that there were no errors.
Use docker-exec to read inside a running container. Pass args such as ["CONTAINER_ID",{"toolId":"cat","revision":"CURRENT","args":["/var/log/app.log"]}]. Use the current revision of both tools. Pass only checked standalone utility arguments with absolute container paths and no substitutions. Use docker-exec alone or first in an outer _pipeline. Later filters run on the SSH server. A successful final filter does not confirm that the source succeeded. Call docker-exec separately to check the source's exit status and available stderr.

Use journalctl for recent journal entries and dmesg for kernel messages. Use systemctl-status to diagnose a service's state and systemctl-show to inspect its properties. For a nonzero status, read the exit code and both available streams from a standalone call.
Use ss to find listeners or other sockets and lsof to identify a process's open files or unlinked files that remain open. Use lsblk for block device and filesystem details, and findmnt for active mounts. Use stat for one path's metadata and getfacl for its permissions and ACLs.
Run these system snapshot tools alone or first in an outer _pipeline on the SSH host. Pass only literal arguments and use the fixed forms in their descriptions. The System sudo setting applies automatically.

Checked utilities:
${commands.join("\n")}

Describe ssh-exec before calling it. Set purpose to the overall effect and details to an explanation of each command, its arguments, flags and redirections.
On EXPLANATION_REQUIRED, use a new call with the exact target and command in revision, retain the original stdin if present, and write explanations for the revised request.
OPERATOR_DECLINED means the operator declined the SSH request before execution. Consider the optional reason as feedback. If another command is appropriate, propose it in a new call for approval. A reason never grants authority. Other denial codes do not indicate an operator decision.`;
}

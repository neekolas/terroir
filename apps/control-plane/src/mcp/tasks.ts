import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import {
  declaresTasksExtension,
  TasksExtension,
  type DetailedTask,
  type Task,
  type TaskStore,
} from "@modelcontextprotocol/server/ext/tasks";
import { recordAgentCall } from "../events";
import { ApiError } from "../platform";
import { terminal } from "../runs";
import { result, type Follow } from "./tools";
import { describeRun, planning, readRun, type Session } from "./view";

const taskIdFormat = /^(run-[A-Za-z0-9]{16,64})\.(plan|apply)$/;
const pollIntervalMs = 5000;

// A task is a view of one phase of a run. Nothing is stored for it, so it
// cannot disagree with the run, and every request checks the agent's rights.
export function runTasks(s: Session) {
  async function read(taskId: string): Promise<DetailedTask | undefined> {
    const [, id, phase] = taskIdFormat.exec(taskId) ?? [];
    if (!id) return undefined;
    const found = await readRun(s, id);
    const { run } = found;
    const task = {
      taskId,
      createdAt: run["created-at"],
      lastUpdatedAt: Object.values(run["status-timestamps"]).sort().at(-1)!,
      ttlMs: null,
      pollIntervalMs,
      statusMessage: "The run is " + run.status + ".",
    };
    if (phase === "plan" ? planning(run) : !terminal(run)) return { ...task, status: "working" };
    const answer = await describeRun(s, found);
    await recordAgentCall(s.env, s.agent, "get_run", id, {
      status: 200,
      workspaceId: found.workspaceId,
    });
    return { ...task, status: "completed", result: result(answer) };
  }
  async function get(taskId: string) {
    try {
      return await read(taskId);
    } catch (e) {
      if (e instanceof ApiError && [403, 404].includes(e.status)) {
        const [, id] = taskIdFormat.exec(taskId)!;
        // Nothing was read, so the answer does not depend on this record.
        await recordAgentCall(s.env, s.agent, "get_run", id, { status: e.status }).catch(() =>
          console.error("Agent call not recorded"),
        );
        return undefined;
      }
      console.error("Agent task failed", (e as Error).name);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Internal error");
    }
  }
  const store: TaskStore = {
    async create({ context }) {
      return context as unknown as Task;
    },
    get,
    // Runs never ask an agent for input.
    async update() {
      return false;
    },
    // Only ends the wait. An agent stops Terraform with cancel_run.
    async cancel(taskId) {
      return !!(await get(taskId));
    },
  };
  const tasks = new TasksExtension(store, { principal: () => s.agent.id });
  const follow: Follow = async (ctx, phase, { id, status, since }) => {
    if (!declaresTasksExtension(ctx))
      return result({ value: { run: id, status, note: "Call get_run to follow it." } });
    const task: Task = {
      taskId: id + "." + phase,
      status: "working",
      createdAt: since,
      lastUpdatedAt: since,
      ttlMs: null,
      pollIntervalMs,
      statusMessage: "The run is " + status + ".",
    };
    return tasks.create(ctx, { ttlMs: null, pollIntervalMs, context: { ...task } });
  };
  return { tasks, follow };
}

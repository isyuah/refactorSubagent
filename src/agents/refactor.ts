import type { SessionStore } from "@anthropic-ai/claude-agent-sdk";
import type { Logger } from "../runtime/log.js";
import { StageFailureError } from "../runtime/stage-failure.js";
import { runAgent } from "./driver.js";
import { REFACTOR_SYSTEM, refactorPrompt } from "./prompts.js";
import { cRefactorSkillContext } from "./workflow-skills.js";
import { DEFAULT_LIMITS, type SessionLimits } from "../config/limits.js";

/**
 * Tools granted to the refactor session. Bash lets the agent verify its own
 * work (syntax check, compile, run the test binary) inside the disposable
 * candidate worktree instead of handing an unverified edit to the expensive
 * baseline/candidate gate. It can also reach outside that worktree, which is
 * why the host never trusts this session's state: it re-measures the diff and
 * re-runs the authoritative workflows.
 */
export const REFACTOR_AGENT_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
] as const;

/**
 * Techniques skill (c-refactor plugin) enabled for this session. Host-loaded
 * with user-invocable:false — hidden from the user's slash-command menu, but
 * still model-invocable through the Skill tool. Knowledge only; no extra
 * capability.
 */
export const REFACTOR_SKILLS = ["c-refactor:c-refactor-techniques"] as const;

/**
 * Refactor Agent — edits the candidate worktree. The refactor is deliberately
 * unbounded (no modification-scope manifest): the agent decides what to
 * change, and the behavior-preservation gate (identical workflows on baseline
 * vs candidate) is what keeps the change honest. The candidate runs in a
 * disposable worktree, so even a destructive edit cannot damage the repo.
 */
export async function runRefactor(
  worktreeDir: string,
  task: string,
  sessionHooks?: {
    readonly limits?: SessionLimits;
    readonly logger?: Logger;
    readonly sessionStore?: SessionStore;
  },
): Promise<{ summary: string; dialogueId?: string }> {
  const limits = sessionHooks?.limits ?? DEFAULT_LIMITS.sessions.refactor;
  const run = await runAgent({
    role: "refactor",
    cwd: worktreeDir,
    prompt: refactorPrompt(task, cRefactorSkillContext()),
    systemPrompt: REFACTOR_SYSTEM,
    allowedTools: [...REFACTOR_AGENT_TOOLS],
    skills: [...REFACTOR_SKILLS],
    maxTurns: limits.maxTurns,
    model: limits.model,
    timeoutMs: limits.deadlineMs ?? undefined,
    stallTimeoutMs: limits.stallMs,
    logger: sessionHooks?.logger,
    sessionStore: sessionHooks?.sessionStore,
  });

  if (run.isError && run.result.length === 0) {
    throw new StageFailureError("refactor agent failed without a summary", {
      category: "model-session",
      component: "refactor-session",
      retryable: true,
      detail: { is_error: true, timed_out: run.timedOut, stalled: run.stalled === true },
    });
  }
  // The conversation id lets the feedback loop continue THIS dialogue after a
  // failed verification instead of paying for a fresh session to re-read the
  // project (the continuation carries the full authoring context).
  return {
    summary: run.result,
    ...(run.sessionId !== undefined ? { dialogueId: run.sessionId } : {}),
  };
}

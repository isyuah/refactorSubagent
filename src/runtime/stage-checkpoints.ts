import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import type { SessionStore } from "../orchestrator/store.js";
import type { WorkflowsOutcome } from "./stage-flow.js";

/**
 * Stage checkpoints — the resume bookkeeping.
 *
 * After the workflows and refactor stages complete, their host-measured facts
 * are written to <sessionDir>/stage-checkpoints.json. A resume run
 * (stage-resume.ts) reuses a checkpoint only when every fact it references is
 * still verifiable on disk (workflow sources exist, branch exists, repo HEAD
 * unchanged); otherwise the stage simply re-runs. Fail-closed: an unreadable
 * or malformed checkpoint file is treated as absent, never as reusable.
 */

export interface StageCheckpoint {
  readonly stage: "workflows" | "refactor";
  readonly at: string;
  readonly data: Record<string, unknown>;
}

const CheckpointEntry = z.object({
  stage: z.enum(["workflows", "refactor"]),
  at: z.string(),
  data: z.record(z.unknown()),
});
const CheckpointFile = z.object({
  version: z.literal(1),
  session_id: z.string().min(1),
  checkpoints: z.array(CheckpointEntry),
});

/** Persist (rewrite) the checkpoint file for a session. */
export function saveStageCheckpoints(store: SessionStore, checkpoints: readonly StageCheckpoint[]): void {
  const file = {
    version: 1,
    session_id: store.id,
    checkpoints: checkpoints.map((c) => ({ stage: c.stage, at: c.at, data: c.data })),
  };
  CheckpointFile.parse(file);
  writeFileSync(join(store.sessionDir, "stage-checkpoints.json"), JSON.stringify(file, null, 2) + "\n");
}

/**
 * Load a session's checkpoints. Returns them with a diagnostic; a missing file
 * yields an empty list, a malformed one yields an empty list PLUS an error —
 * the caller decides (resume must not reuse, but may still report why).
 */
export function loadStageCheckpoints(
  sessionDir: string,
): { checkpoints: StageCheckpoint[]; error: string | null } {
  const path = join(sessionDir, "stage-checkpoints.json");
  if (!existsSync(path)) return { checkpoints: [], error: null };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return { checkpoints: [], error: `unreadable stage-checkpoints.json: ${errorMessage(error)}` };
  }
  const parsed = CheckpointFile.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { checkpoints: [], error: `malformed stage-checkpoints.json: ${issue?.message ?? "schema mismatch"}` };
  }
  return {
    checkpoints: parsed.data.checkpoints.map((c) => ({ stage: c.stage, at: c.at, data: c.data })),
    error: null,
  };
}

/**
 * Checkpoint payload of a completed workflows stage. Paths are relative to
 * `entry_root` (the root the stage resolved its sources against — usually the
 * repository, but a caller may point it elsewhere), so a resume can re-resolve
 * them without mistaking an external source for a boundary escape.
 */
export function workflowsCheckpointData(
  repoPath: string,
  outcome: WorkflowsOutcome,
): Record<string, unknown> {
  const declared = outcome.declared;
  const entryRoot = outcome.entryRoot ?? repoPath;
  return {
    entry_root: entryRoot.split("\\").join("/"),
    test_entry: relative(entryRoot, declared.testResolution.entry).split("\\").join("/"),
    // The exam source hash is the reuse guard: a repair round may reuse the
    // baseline observations only while this hash (plus the builds' hashes and
    // the repo HEAD) is unchanged.
    test_source_hash: declared.testResolution.sourceHash,
    ...(outcome.dialogueId !== undefined ? { dialogue_id: outcome.dialogueId } : {}),
    workflow_id: declared.workflowId,
    workflow_revision: declared.workflowRevision,
    builds: declared.declaredSet.builds.map((b) => ({
      id: b.id,
      entry: relative(entryRoot, join(repoPath, b.entry)).split("\\").join("/"),
      source_hash: b.source_hash,
      run_local: b.run_local,
      materials: b.materials ?? [],
    })),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

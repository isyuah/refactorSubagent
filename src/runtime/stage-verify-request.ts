import { relative } from "node:path";
import type {
  BehaviorContract,
  DependencyManifest,
  TestSpec,
  WorkflowResolution,
} from "../artifacts/index.js";
import type { WorkflowVerificationRequest } from "./workflow-pipeline.js";
import type { DeclaredAgentResolution, StageContext, VerifyStageInput } from "./stage-flow.js";

/**
 * Request assembly for the host verification stage. The stage flow hands the
 * measured facts in; this module turns them into the single request object
 * `runWorkflowVerification` consumes, including the host-constructed default
 * proposal artifacts the state machine requires (see the comments below).
 */

export function verifyRequestOf(ctx: StageContext, input: VerifyStageInput): WorkflowVerificationRequest {
  const { declared } = input.workflows;
  const firstBuild = declared.buildResolutions[0]!;
  return {
    repoPath: ctx.repoPath,
    worktrees: input.candidate.worktrees,
    store: ctx.store,
    logger: ctx.logger,
    host: input.preflight.host,
    project: input.preflight.project,
    contract: defaultContract(),
    deps: defaultDeps(),
    tests: defaultTests(),
    // Declared mode: DeclaredBuildSet artifact + declared test resolution
    // replace the legacy single build resolution in the state machine.
    buildResolution: {
      kind: "workflow-resolution",
      version: 1,
      workflow_kind: "build",
      mode: "declared",
      workflow_id: "declared-set",
      workflow_revision: 1,
      build_workflow: null,
      entry_root: "workspace",
      root_path: ctx.repoPath,
      entry: "declared-build-set",
      source_hash: declared.declaredSet.source_hash,
      candidate_entries: [],
      reason: "declared build set",
    },
    testResolution: declaredResolutionArtifact(declared),
    build: firstBuild,
    test: declared.testResolution,
    declaredSet: declared.declaredSet,
    declaredBuilds: declared.buildResolutions,
    materials: declared.materials,
    injectedFiles: input.injectedFiles,
    patch: {
      branch: input.patch.branch,
      commit_sha: input.patch.commit_sha,
      changed_files: [...input.patch.changed_files],
      summary: input.patch.summary,
    },
    limits: ctx.limits,
    ...(ctx.knownEnvironmentPatterns !== undefined
      ? { knownEnvironmentPatterns: ctx.knownEnvironmentPatterns }
      : {}),
  };
}

/** Test workflow-resolution artifact (declared mode, no single build ref). */
function declaredResolutionArtifact(declared: DeclaredAgentResolution): WorkflowResolution {
  return {
    kind: "workflow-resolution",
    version: 1,
    workflow_kind: "test",
    mode: "declared",
    workflow_id: declared.workflowId,
    workflow_revision: declared.workflowRevision,
    build_workflow: null,
    entry_root: "workspace",
    root_path: declared.testResolution.entry,
    entry: relative(declared.testResolution.entry, declared.testResolution.entry).length === 0
      ? "test-workflow"
      : declared.testResolution.entry,
    source_hash: declared.testResolution.sourceHash,
    candidate_entries: [],
    reason: "declared test workflow",
  };
}

/**
 * Host-constructed default proposal artifacts. In the declared-mode flow the
 * behavior contract, dependency list and test spec are decided inside the AI
 * sessions (test workflow declares expectations; the build/test workflows
 * self-drive). The state machine still requires these artifacts to advance
 * INIT → CONTRACT_READY → DEPENDENCY_READY → TESTS_READY, so the
 * host submits minimal, semantically-neutral placeholders that carry no
 * verification meaning — the real gate is the DeclaredBuildSet + expectation
 * diff that follows.
 */
function defaultContract(): BehaviorContract {
  const ignore = { mode: "ignore" as const };
  return {
    kind: "behavior-contract",
    version: 1,
    channels: {
      exit_code: ignore,
      signals: ignore,
      stdout: ignore,
      stderr: ignore,
      filesystem: ignore,
    },
    allowed_change: { internal_structure: true, execution_time: true },
    notes: ["host-derived placeholder: expectations are declared by the test workflow"],
  };
}

function defaultDeps(): DependencyManifest {
  return {
    kind: "dependency-manifest",
    version: 1,
    dependencies: [
      {
        name: "none-declared",
        kind: "time",
        strategy: "reject",
        evidence: [],
        notes: "host-derived placeholder: no static dependency analysis in declared mode",
      },
    ],
  };
}

function defaultTests(): TestSpec {
  return {
    kind: "test-spec",
    version: 1,
    cases: [
      {
        id: "self-driven",
        kind: "differential",
        argv: [],
        stdin: "",
        fixtures: [],
      },
    ],
  };
}

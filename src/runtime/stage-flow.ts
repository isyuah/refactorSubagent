import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type {
  FailureCategory,
  FailureReport,
  HostPreflight,
  ProjectDetection,
} from "../artifacts/index.js";
import { runRefactor } from "../agents/refactor.js";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { SessionStore } from "../orchestrator/store.js";
import { E2ELogger } from "./e2e-log.js";
import { StageFailureError } from "./stage-failure.js";
import { abort, abortReason, persistFailureReport, verificationAbortAttribution } from "./stage-abort.js";
import { saveStageCheckpoints, workflowsCheckpointData, type StageCheckpoint } from "./stage-checkpoints.js";
import { verifyRequestOf } from "./stage-verify-request.js";
import { promoteRunLocalBuilds } from "./run-local-builds.js";
import { precheckDeclaredExam } from "./exam-precheck.js";
import { FileSessionStore } from "./session-store.js";
import { detectCProject } from "./project-detector.js";
import { probeHost } from "./host-preflight.js";
import {
  runWorkflowVerification,
  type WorkflowVerificationOutcome,
} from "./workflow-pipeline.js";
import { applyInjections, type InjectionSpec } from "./inject.js";
import { TrackedRepositoryGuard, type IntegrityInput } from "./verification-integrity.js";
import type { VerificationMaterial } from "../workflow/verification-materials.js";
import {
  commitCandidateChanges,
  createWorktrees,
  releaseWorktree,
  resolveHead,
  type WorktreePair,
} from "./worktree.js";
import type { TestWorkflowResolution } from "../workflow/test-workflow.js";
import type { BuildWorkflowResolution } from "../workflow/build-workflow.js";
import type { DeclaredBuildSet as DeclaredBuildSetValue } from "../artifacts/index.js";
import {
  describeLimits,
  resolveLimits,
  type Limits,
} from "../config/limits.js";
import type { LayerOverrides } from "../config/layers.js";
import { runDeclaredResolution } from "./author-workflows.js";
export { buildDeclaredResolution } from "./author-workflows.js";
// Resume consumers (stage-resume.ts) and external callers keep importing the
// checkpoint surface from the stage-flow module; the implementation lives in
// stage-checkpoints.ts.
export { loadStageCheckpoints } from "./stage-checkpoints.js";
export { saveStageCheckpoints, type StageCheckpoint };
import { RunReportCollector, type ProgressObserver, type RunConfiguration, type RunReport, type RunStage } from "./progress.js";

/**
 * stage-flow — the pipeline as a flow of typed stages.
 *
 * The state machine (Orchestrator) and every execution decision belong to the
 * host; a stage only produces the next input of the flow. Stages can be
 * replaced per run (`flow`), which is how one capability at a time gets tested
 * through the REAL pipeline instead of a unit test that re-implements it:
 *
 *   runStageFlow({ ...req, flow: { workflows: presetWorkflowsStage(spec) } })
 *   runStageFlow({ ...req, flow: { refactor: patchRefactorStage("fix.patch") } })
 *
 * Host-owned invariants, never replaceable by a stage:
 *   - artifact submission and state transitions (Orchestrator);
 *   - the candidate commit and the diff measurement against the base commit;
 *   - the gate sequence: project detection, non-empty change set, non-empty
 *     declared build set;
 *   - worktree cleanup and run-local build promotion.
 *
 * The verification stage CAN be replaced, but a run that replaced it is
 * recorded as non-authoritative (`stage-provenance.json` and
 * `result.provenance.verification_authoritative`): a verdict must never be
 * mistaken for a host-measured one.
 */

/** Stages in execution order. */
export const STAGE_NAMES = [
  "preflight",
  "workflows",
  "prepare",
  "refactor",
  "verify",
] as const;

export type StageName = (typeof STAGE_NAMES)[number];

/**
 * Structured attribution a stage may attach to a halt. The stage it belongs to
 * is the one that returned the halt, so it is not repeated here. Without it the
 * abort falls back to { category: "internal", component: "stage-flow" }.
 */
export interface StageFailureAttribution {
  readonly category: FailureCategory;
  readonly component: string;
  readonly retryable?: boolean;
  readonly detail?: Record<string, unknown>;
}

/** A stage may refuse to continue; the composer turns this into an abort. */
export interface StageHalt {
  readonly halt: true;
  readonly reason: string;
  /** Structured attribution persisted as artifacts/failure-report.json. */
  readonly attribution?: StageFailureAttribution;
}

export function halt(reason: string, attribution?: StageFailureAttribution): StageHalt {
  return attribution === undefined
    ? { halt: true, reason }
    : { halt: true, reason, attribution };
}

export type StageResult<T> = T | StageHalt;

export function isHalt<T>(value: StageResult<T>): value is StageHalt {
  const maybe = value as { halt?: unknown } | null;
  return typeof value === "object" && maybe !== null && maybe.halt === true;
}

export interface StageFlowRequest {
  /** Test-plan scope and local conversation used by later script repairs. */
  readonly workflowContext?: { readonly scope: string; readonly dialogue?: { readonly id: string; readonly root: string } };
  /** Git repository containing the base C project. */
  readonly repoPath: string;
  /** Natural-language task given to workflow writers and the Refactor agent. */
  readonly task: string;
  /** Root under which the durable session is created. */
  readonly sessionRoot: string;
  /**
   * Caller-owned root for the baseline/candidate worktrees. When set, the pair
   * is reused across runs (reset in place, warm build outputs kept) and never
   * deleted by this run — the caller owns its lifetime. Omitted: the pair lives
   * under the session directory and is deleted when the run ends.
   */
  readonly worktreeRoot?: string;
  /**
   * Judgement material copied into both worktrees after the candidate commit
   * and before verification. The refactor session never sees it; the verdict
   * still comes from the host verification stage.
   */
  readonly injections?: readonly InjectionSpec[];
  readonly sessionId: string;
  /** Shared AI transcript directory for all rounds of one feedback run. */
  readonly dialogueRoot?: string;
  /** CLI layers on top of the user/project config files (see config/limits). */
  readonly limitOverrides?: LayerOverrides;
  readonly knownEnvironmentPatterns?: readonly RegExp[];
  /**
   * 出卷后、重构前先在原版代码上完整执行一遍考卷（构建 + 测试 + 自洽检查）。
   * 考卷缺陷（构建方案写歪、脚本报错、both-matches 冻结值写错）在这里暴露，
   * 由反馈路由交给对应修复通道，而不是让重构烧完时间才发现。
   * 默认关闭；run 命令行入口开启（testset 的预置考卷无需重复彩排）。
   */
  readonly examPrecheck?: boolean;
  /** 预检只应在本轮实际使用的 base 恰为当前 HEAD 时运行；修复轮显式传入。 */
  readonly precheckBaseSha?: string;
  readonly logger?: E2ELogger;
  readonly onProgress?: ProgressObserver;
  /** Optional entry-point configuration metadata for the durable run report. */
  readonly configuration?: RunConfiguration;
  /** Stage implementations; omitted stages use the host defaults. */
  readonly flow?: StageFlow;
  /**
   * Set when this run resumes a previously aborted one (see stage-resume.ts).
   * Purely descriptive — written to stage-provenance.json so a resumed run's
   * record states which stages were reused instead of re-executed.
   */
  readonly resume?: {
    readonly sourceSessionId: string;
    readonly reusedStages: readonly StageName[];
  };
}

export interface DeclaredAgentResolution {
  /** DeclaredBuildSet artifact carrying the whole declaration. */
  readonly declaredSet: DeclaredBuildSetValue;
  readonly testResolution: TestWorkflowResolution;
  /** Resolved build workflows, in declaration order. */
  readonly buildResolutions: readonly BuildWorkflowResolution[];
  readonly materials: readonly VerificationMaterial[];
  readonly testSource: string;
  readonly workflowId: string;
  readonly workflowRevision: number;
}

/** Which stages came from the caller instead of the host. */
export interface StageProvenance {
  readonly injected: readonly StageName[];
  /** False when the caller replaced the verification stage. */
  readonly verification_authoritative: boolean;
  /** Present when the run resumed a previously aborted session. */
  readonly resume?: {
    readonly source_session: string;
    readonly reused_stages: readonly StageName[];
  };
}

export interface StageFlowResult {
  readonly report: RunReport;
  readonly store: SessionStore;
  readonly state: string;
  readonly refactorSummary: string;
  /** SDK conversation id of the refactor dialogue (null when the flow never
   *  reached a refactor session or the session reported none). The feedback
   *  loop continues this conversation on repair rounds. */
  readonly refactorDialogueId: string | null;
  /** SDK conversation id of the test-writer dialogue (null when the flow never
   *  reached an authoring session or it reported none). The feedback loop
   *  continues this conversation on exam-repair rounds. */
  readonly workflowsDialogueId: string | null;
  /** Host-measured candidate facts (null before the refactor commit). Repair
   *  rounds rebuild from this branch and base. */
  readonly patch: PatchFacts | null;
  readonly declared: DeclaredAgentResolution | null;
  readonly verification: WorkflowVerificationOutcome | null;
  readonly provenance: StageProvenance;
  /** Structured attribution of the abort; null unless the run aborted. */
  readonly failure: FailureReport | null;
  readonly logDir: string;
}

/** Preserve a completed gate verdict and evidence when final cleanup itself fails. */
export class StageFlowFinalizationError extends Error {
  constructor(readonly result: StageFlowResult, cause: unknown) {
    super(`run finalization failed: ${errorMessage(cause)}`, { cause });
    this.name = "StageFlowFinalizationError";
  }
}

/** Everything a stage may read; run configuration plus host-owned accumulators. */
export interface StageContext {
  readonly repoPath: string;
  readonly task: string;
  readonly sessionRoot: string;
  /** Caller-owned worktree root, when the run must reuse a persistent pair. */
  readonly worktreeRoot?: string;
  readonly sessionId: string;
  /** Durable session: artifact submission and state transitions. */
  readonly store: SessionStore;
  readonly logger: E2ELogger;
  readonly sessionStore: FileSessionStore;
  readonly limits: Limits;
  readonly knownEnvironmentPatterns?: readonly RegExp[];
}

export interface PreflightOutcome {
  readonly host: HostPreflight;
  readonly project: ProjectDetection;
}

export interface WorkflowsOutcome {
  readonly declared: DeclaredAgentResolution;
  /** Root the declared entries were resolved against and must stay inside.
   *  Defaults to the repository when the stage does not say otherwise. */
  readonly entryRoot?: string;
  /** SDK conversation id of the authoring dialogue; the feedback loop
   *  continues THIS conversation when the exam needs a script repair. */
  readonly dialogueId?: string;
}

/** Branch + worktree pair the refactor stage edits and verification measures. */
export interface CandidateWorkspace {
  readonly branch: string;
  readonly baseSha: string;
  readonly worktrees: WorktreePair;
}

export interface RefactorOutcome {
  readonly summary: string;
  /** SDK conversation id of the refactor dialogue; the feedback loop
   *  continues THIS conversation on repair rounds instead of paying for a
   *  fresh session to re-read the whole project. */
  readonly dialogueId?: string;
}

/** Host-measured candidate facts handed to the verification stage. */
export interface PatchFacts {
  readonly branch: string;
  readonly base_sha: string;
  readonly commit_sha: string;
  readonly changed_files: readonly string[];
  readonly summary: string;
}

export interface RefactorStageInput {
  readonly preflight: PreflightOutcome;
  readonly workflows: WorkflowsOutcome;
  readonly candidate: CandidateWorkspace;
}

export interface VerifyStageInput {
  readonly preflight: PreflightOutcome;
  readonly workflows: WorkflowsOutcome;
  readonly candidate: CandidateWorkspace;
  readonly refactor: RefactorOutcome;
  readonly patch: PatchFacts;
  readonly injectedFiles: readonly IntegrityInput[];
}

export type PreflightStage = (ctx: StageContext) => Promise<StageResult<PreflightOutcome>>;
export type WorkflowsStage = (
  ctx: StageContext,
  input: { readonly preflight: PreflightOutcome },
) => Promise<StageResult<WorkflowsOutcome>>;
export type PrepareStage = (
  ctx: StageContext,
  input: { readonly preflight: PreflightOutcome; readonly workflows: WorkflowsOutcome },
) => Promise<StageResult<CandidateWorkspace>>;
export type RefactorStage = (
  ctx: StageContext,
  input: RefactorStageInput,
) => Promise<StageResult<RefactorOutcome>>;
export type VerifyStage = (
  ctx: StageContext,
  input: VerifyStageInput,
) => Promise<StageResult<WorkflowVerificationOutcome>>;

/** Replaceable stages. Every omission falls back to the host default (AI-backed). */
export interface StageFlow {
  readonly preflight?: PreflightStage;
  readonly workflows?: WorkflowsStage;
  readonly prepare?: PrepareStage;
  readonly refactor?: RefactorStage;
  readonly verify?: VerifyStage;
}

const hostVerificationStages = new WeakSet<VerifyStage>();

/**
 * Run one complete pipeline: the host composes the stages, owns the state
 * machine, and measures everything that a verdict depends on.
 */
export async function runStageFlow(req: StageFlowRequest): Promise<StageFlowResult> {
  const flow = req.flow ?? {};
  const authoritativeVerify = flow.verify === undefined || hostVerificationStages.has(flow.verify);
  const provenance: StageProvenance = {
    injected: STAGE_NAMES.filter((name) => name === "verify" ? !authoritativeVerify : flow[name] !== undefined),
    verification_authoritative: authoritativeVerify,
    ...(req.resume !== undefined
      ? {
          resume: {
            source_session: req.resume.sourceSessionId,
            reused_stages: req.resume.reusedStages,
          },
        }
      : {}),
  };
  const store = SessionStore.create(req.sessionRoot, req.sessionId);
  const orch = new Orchestrator(store);
  const { limits, sources: limitSources, missing: missingLimitFiles } = resolveLimits({
    repoRoot: req.repoPath,
    overrides: req.limitOverrides,
  });
  writeFileSync(
    join(store.sessionDir, "limits.json"),
    JSON.stringify({ resolved: limits, sources: limitSources, missing: missingLimitFiles }, null, 2) + "\n",
  );
  const logger = req.logger ?? new E2ELogger(
    join(req.sessionRoot, ".refactor", "e2e"),
    req.sessionId,
  );
  const collector = new RunReportCollector();
  const unsubscribeReport = logger.subscribe((event) => collector.accept(event));
  const unsubscribeProgress = req.onProgress ? logger.subscribe(req.onProgress) : () => {};
  logger.info(`limits resolved: ${describeLimits(limits)}`, {
    sources: limitSources,
    missing: missingLimitFiles,
  });
  // Mirror every AI session transcript (tool calls, subagent text, results)
  // under the run dir so slow runs can be analyzed at full fidelity without
  // raising the run.jsonl log level. One adapter per run; the SDK key is
  // {projectKey, sessionId} so each session lands in its own file.
  const sessionStore = new FileSessionStore(req.dialogueRoot ?? logger.runDir);
  const ctx: StageContext = {
    repoPath: req.repoPath,
    task: req.task,
    sessionRoot: req.sessionRoot,
    ...(req.worktreeRoot !== undefined ? { worktreeRoot: req.worktreeRoot } : {}),
    sessionId: req.sessionId,
    store,
    logger,
    sessionStore,
    limits,
    ...(req.knownEnvironmentPatterns !== undefined
      ? { knownEnvironmentPatterns: req.knownEnvironmentPatterns }
      : {}),
  };
  let declared: DeclaredAgentResolution | null = null;
  let verification: WorkflowVerificationOutcome | null = null;
  let refactorSummary = "";
  let refactorDialogueId: string | null = null;
  let workflowsDialogueId: string | null = null;
  let measuredPatch: PatchFacts | null = null;
  let worktrees: WorktreePair | null = null;
  // The catch-all attributes a thrown error to the stage in progress; halts
  // carry their own stage at the call site.
  let currentStage: StageName = "preflight";
  // Stage-completion facts for resume; rewritten after each completed stage.
  const checkpoints: StageCheckpoint[] = [];
  const done = (): Omit<StageFlowResult, "report"> =>
    result({
      store,
      logger,
      declared,
      verification,
      refactorSummary,
      refactorDialogueId,
      workflowsDialogueId,
      measuredPatch,
      provenance,
    });

  const execute = async (): Promise<Omit<StageFlowResult, "report">> => {
    try {
      const originalRepository = new TrackedRepositoryGuard(req.repoPath);
      if (provenance.resume) logger.progress({ type: "resume", ...provenance.resume });
      logger.phase("PREFLIGHT");
      logger.artifact("stage-provenance.json", provenance);
      if (provenance.injected.length > 0) {
        logger.info("stage flow overrides active", {
          injected: provenance.injected.join(", "),
          verification_authoritative: provenance.verification_authoritative,
          ...(provenance.resume !== undefined ? { resume: provenance.resume } : {}),
        });
      }
      const preflight = await measureStage(logger, "preflight", () => (flow.preflight ?? defaultPreflightStage)(ctx));
      if (isHalt(preflight)) {
        abort(orch, ctx, "preflight", preflight.reason, preflight.attribution);
        return done();
      }
      logger.progress({ type: "preflight", host: preflight.host, project: preflight.project });
      if (preflight.project.status === "no-c-sources") {
        abort(orch, ctx, "preflight", `project detection blocked: ${preflight.project.reason}`, {
          category: "project",
          component: "project-detection",
          retryable: false,
          detail: {
            status: preflight.project.status,
            reason: preflight.project.reason,
            primary_build_system: preflight.project.primary_build_system ?? null,
          },
        });
        return done();
      }
      currentStage = "workflows";

      logger.phase("WORKFLOW_SESSION");
      const workflows = await measureStage(logger, "workflows", () => (flow.workflows ?? defaultWorkflowsStage)(ctx, {
        preflight,
      }));
      originalRepository.assertUnchanged("after workflow authoring");
      if (isHalt(workflows)) {
        abort(orch, ctx, "workflows", workflows.reason, workflows.attribution);
        return done();
      }
      declared = workflows.declared;
      if (workflows.dialogueId !== undefined) workflowsDialogueId = workflows.dialogueId;
      checkpoints.push({ stage: "workflows", at: now(), data: workflowsCheckpointData(req.repoPath, workflows) });
      saveStageCheckpoints(store, checkpoints);
      if (req.examPrecheck === true && declared !== null) {
        await runExamPrecheck({
          repoPath: req.repoPath,
          logger,
          limits: ctx.limits,
          host: preflight.host,
          project: preflight.project,
          declared,
          customPrepare: flow.prepare !== undefined,
          precheckBaseSha: req.precheckBaseSha,
          injections: req.injections,
        });
      }

      currentStage = "prepare";
      logger.phase("PREPARE");
      const prepared = await measureStage(logger, "prepare", () => (flow.prepare ?? defaultPrepareStage)(ctx, { preflight, workflows }));
      if (isHalt(prepared)) {
        abort(orch, ctx, "prepare", prepared.reason, prepared.attribution);
        return done();
      }
      worktrees = prepared.worktrees;
      logger.progress({ type: "workspace", branch: prepared.branch, base_sha: prepared.baseSha,
        baseline_dir: worktrees.baselineDir, candidate_dir: worktrees.candidateDir });
      const baselineRepository = new TrackedRepositoryGuard(worktrees.baselineDir);

      currentStage = "refactor";
      logger.phase("REFACTOR");
      const refactored = await measureStage(logger, "refactor", () => (flow.refactor ?? defaultRefactorStage)(ctx, {
        preflight,
        workflows,
        candidate: prepared,
      }));
      originalRepository.assertUnchanged("after candidate refactoring");
      baselineRepository.assertUnchanged("after candidate refactoring");
      if (isHalt(refactored)) {
        abort(orch, ctx, "refactor", refactored.reason, refactored.attribution);
        return done();
      }
      refactorSummary = refactored.summary;
      if (refactored.dialogueId !== undefined) refactorDialogueId = refactored.dialogueId;
      logger.artifact("refactor-summary.json", { summary: refactored.summary });
      logger.info("refactor stage completed", { stage_source: flow.refactor === undefined ? "agent" : "injected" });

      // The host measures the candidate itself: a stage reports a summary, never
      // the change set, and a stage that changed nothing cannot reach verification.
      const summaryLine = firstSummaryLine(refactored.summary) ?? req.task;
      const changedFiles = commitCandidateChanges(prepared.worktrees.candidateDir, prepared.baseSha, summaryLine);
      if (changedFiles.length === 0) {
        abort(orch, ctx, "refactor", "refactor agent made no changes", {
          category: "gate",
          component: "change-set-measurement",
          retryable: false,
          detail: { branch: prepared.branch, base_sha: prepared.baseSha },
        });
        return done();
      }
      const patch: PatchFacts = {
        branch: prepared.branch,
        base_sha: prepared.baseSha,
        commit_sha: gitIn(prepared.worktrees.candidateDir, ["rev-parse", "HEAD"]),
        changed_files: changedFiles,
        summary: summaryLine.slice(0, 500),
      };
      measuredPatch = patch;
      logger.artifact("patch-candidate.json", patch);
      logger.progress({ type: "candidate", candidate: patch });
      // Refactor checkpoint: written only after the host measured the commit,
      // so a resume never replays an unmeasured half-state. The dialogue id
      // rides along so a feedback round can continue the SAME conversation.
      checkpoints.push({
        stage: "refactor",
        at: now(),
        data: {
          branch: patch.branch,
          base_sha: patch.base_sha,
          commit_sha: patch.commit_sha,
          summary: patch.summary,
          ...(refactorDialogueId !== null ? { dialogue_id: refactorDialogueId } : {}),
        },
      });
      saveStageCheckpoints(store, checkpoints);

      // Judge material comes back only now: the candidate is committed (so the
      // injection cannot appear in the measured change set) and the refactor
      // session is over (so it never saw what it is judged by). The verification
      // stage itself is untouched and stays authoritative.
      const injectedFiles = injectJudgeMaterial(prepared.worktrees, req.injections, logger);

      currentStage = "verify";
      logger.phase("VERIFICATION");
      if (declared === null || declared.buildResolutions.length === 0) {
        abort(orch, ctx, "verify", "declared workflow resolution missing or empty build set", {
          category: "resolution",
          component: "declared-build-set",
          retryable: false,
          detail: { build_resolutions: declared?.buildResolutions.length ?? null },
        });
        return done();
      }
      logger.info("workflow verification started", { phase_detail: "all declared builds + observations on both sides" });
      const verificationStarted = performance.now();
      const verified = await measureStage(logger, "verify", () => (flow.verify ?? defaultVerifyStage)(ctx, {
        preflight,
        workflows,
        candidate: prepared,
        refactor: refactored,
        patch,
        injectedFiles: [...injectedFiles.values()],
      }));
      if (isHalt(verified)) {
        abort(orch, ctx, "verify", verified.reason, verified.attribution);
        return done();
      }
      verification = verified;
      logger.info("workflow verification completed", {
        duration_ms: Math.round(performance.now() - verificationStarted),
      });
      if (store.state === "ABORTED") {
        // The verification pipeline aborted the session itself (build or test
        // execution failure) with a plain reason on the store; attribute it here
        // from the measured outcome. orch.abort must NOT run again: ABORTED is
        // terminal (R7), so this persists the report only.
        const reason = abortReason(store) ?? "workflow verification aborted";
        persistFailureReport(ctx, "verify", reason, verificationAbortAttribution(verification));
      }
      return done();
    } catch (error) {
      const reason = errorMessage(error);
      const info = error instanceof StageFailureError ? error.info : undefined;
      abort(orch, ctx, currentStage, reason, {
        category: info?.category ?? "internal",
        component: info?.component ?? "stage-flow",
        retryable: info?.retryable ?? false,
        detail: info?.detail ?? {},
      });
      return done();
    } finally {
      logger.phase("CLEANUP");
      await measureStage(logger, "cleanup", async () => {
        timed(logger, "worktree cleanup", () => {
          worktrees?.cleanup();
        });
        if (store.state === "ACCEPTED") {
          await promoteRunLocalBuilds(declared, req.repoPath, logger);
          logger.finish("accepted", "workflow verification accepted candidate");
        }
        else if (store.state === "REJECTED") logger.finish("rejected", "workflow verification rejected candidate");
        else if (store.state === "ABORTED") {
          // Every abort path records its reason on the session store, including the
          // direct Orchestrator.abort calls that never touch the logger: read it
          // back so the run journal states WHY the run stopped.
          const reason = abortReason(store) ?? "workflow verification aborted";
          logger.abort(reason);
          logger.finish("aborted", reason);
        }
      });
      logger.close();
    }
  };
  try {
    let completed: Omit<StageFlowResult, "report">;
    let finalizationError: unknown;
    try { completed = await execute(); }
    catch (error) {
      finalizationError = error;
      completed = done();
      logger.error(`run finalization failed: ${errorMessage(error)}`);
      logger.finish("error", "run finalization failed; verification verdict retained in run-summary.json");
      logger.close();
    }
    const report = collector.finish({ session: req.sessionId, repo: req.repoPath, task: req.task,
      state: store.state, abort_reason: abortReason(store), failure: completed.failure, resume: provenance.resume ?? null,
      decision_reason: [...store.history].reverse().find((entry) => entry.to === store.state)?.note ?? null,
      finalization_error: finalizationError === undefined ? null : errorMessage(finalizationError),
      elapsed_ms: logger.elapsedMs(), limits, limit_sources: limitSources,
      limit_overrides: req.limitOverrides?.values ?? [], configuration: req.configuration ?? null,
      refactor_summary: refactorSummary, log_dir: logger.runDir,
      report_path: join(logger.artifactsDir, "run-summary.json") },
      completed.declared?.declaredSet.builds.map((build) => build.id) ?? []);
    logger.artifact("run-summary.json", report);
    const finalized = { ...completed, report };
    if (finalizationError !== undefined) throw new StageFlowFinalizationError(finalized, finalizationError);
    return finalized;
  } finally {
    unsubscribeProgress();
    unsubscribeReport();
  }
}

/** Host default: measure the host and detect the project. */
export const defaultPreflightStage: PreflightStage = async (ctx) => {
  const host = timed(ctx.logger, "host probe", () => {
    const probed = probeHost(ctx.repoPath, { toolTimeoutMs: ctx.limits.probes.hostMs });
    ctx.store.saveHostPreflight(probed);
    ctx.logger.artifact("host-preflight.json", probed);
    return probed;
  });
  const project = timed(ctx.logger, "project detection", () => {
    const detected = detectCProject(ctx.repoPath);
    ctx.store.saveProjectDetection(detected);
    ctx.logger.artifact("project-detection.json", detected);
    return detected;
  });
  ctx.logger.info("C project preflight completed", {
    status: project.status,
    primary_build_system: project.primary_build_system,
    adapter: project.adapter,
    source_file_count: project.source_files.length,
  });
  return { host, project };
};

/** Host default: the AI test-writer declares the build set and the test workflow. */
export const defaultWorkflowsStage: WorkflowsStage = async (ctx, input) => {
  ctx.logger.info("running test-writer session (declare build deps, author TestWorkflow)");
  ctx.logger.startHeartbeat(5_000);
  const sessionStarted = performance.now();
  let declared: DeclaredAgentResolution;
  let testWriterDialogueId: string | undefined;
  try {
    const authored = await runDeclaredResolution({
      repoDir: ctx.repoPath,
      sessionRoot: ctx.store.sessionDir,
      sessionId: ctx.sessionId,
      task: ctx.task,
      host: input.preflight.host,
      project: input.preflight.project,
      logger: ctx.logger,
      sessionStore: ctx.sessionStore,
      limits: ctx.limits.sessions.testWriter,
      policyRepairs: ctx.limits.stages.policyRepairs,
    });
    declared = authored.resolution;
    testWriterDialogueId = authored.dialogueId;
  } finally {
    ctx.logger.stopHeartbeat();
  }
  ctx.logger.info("test-writer session wall time", {
    duration_ms: Math.round(performance.now() - sessionStarted),
  });
  recordDeclaredArtifacts(ctx.logger, declared);
  ctx.logger.info("declared build set resolved", {
    build_count: declared.declaredSet.builds.length,
    test_entry: declared.testResolution.entry,
    test_id: declared.workflowId,
  });
  return {
    declared,
    ...(testWriterDialogueId !== undefined ? { dialogueId: testWriterDialogueId } : {}),
  };
};

/**
 * A workflows stage that CONTINUES the round-1 authoring conversation with
 * failure feedback (exam script-repair lane). Deliverable gates inside the
 * session machinery apply unchanged; the exam is re-authored at the SAME
 * round-1 path so both sides of the repair round run one identical new exam.
 */
export function continuedWorkflowsStage(spec: {
  readonly dialogueId?: string;
  readonly scope?: string;
  readonly feedback: string;
  readonly testEntry: string;
  /** Round 1's e2e dir — the resume reads the authoring conversation from
   *  the store it was persisted to. */
  readonly dialogueRoot: string;
  /** Effective-plan builds (absolute entries) adopted into this round's
   *  registry, so a re-declared dependency set keeps resolving them. */
  readonly adoptBuilds?: readonly { readonly id: string; readonly entry: string }[];
}): WorkflowsStage {
  return async (ctx, input) => {
    ctx.logger.info("continuing test-writer dialogue with failure feedback");
    ctx.logger.startHeartbeat(5_000);
    let declared: DeclaredAgentResolution;
    let dialogueId: string | undefined;
    try {
      const authored = await runDeclaredResolution({
        repoDir: ctx.repoPath,
        sessionRoot: ctx.store.sessionDir,
        sessionId: ctx.sessionId,
        task: spec.scope ?? ctx.task,
        host: input.preflight.host,
        project: input.preflight.project,
        logger: ctx.logger,
        sessionStore: ctx.sessionStore,
        limits: ctx.limits.sessions.testWriter,
        policyRepairs: ctx.limits.stages.policyRepairs,
        testEntryOverride: spec.testEntry,
        ...(spec.dialogueId === undefined ? { brief: `\nVerification scope: ${spec.scope ?? ctx.task}\n${spec.feedback}\nRead the current test at ${spec.testEntry} and adopted build sources before editing.` }
          : { resume: { dialogueId: spec.dialogueId, feedback: spec.feedback } }),
        resumeStoreRoot: spec.dialogueRoot,
        ...(spec.adoptBuilds !== undefined ? { adoptBuilds: spec.adoptBuilds } : {}),
      });
      declared = authored.resolution;
      dialogueId = authored.dialogueId;
    } finally {
      ctx.logger.stopHeartbeat();
    }
    ctx.logger.artifact("declared-build-set.json", declared.declaredSet);
    ctx.logger.artifact("workflow-resolution-test.json", declared.testResolution);
    ctx.logger.artifact("test-workflow.json", { kind: "test-workflow-source", source: declared.testSource });
    return {
      declared,
      ...(dialogueId !== undefined ? { dialogueId } : {}),
    };
  };
}

/** Persist the authored declaration for audit; shared by both workflows stages. */
function recordDeclaredArtifacts(logger: E2ELogger, declared: DeclaredAgentResolution): void {
  logger.artifact("declared-build-set.json", declared.declaredSet);
  logger.artifact("workflow-resolution-test.json", declared.testResolution);
  // testSource is TypeScript source, not JSON — store it as text for audit.
  logger.artifact("test-workflow.json", { kind: "test-workflow-source", source: declared.testSource });
}

/** Host default: create the candidate branch and both worktrees. */
export const defaultPrepareStage: PrepareStage = async (ctx) => {
  const baseSha = resolveHead(ctx.repoPath);
  const branch = `refactor/agent-${ctx.sessionId}`;
  const root = ctx.worktreeRoot ?? ctx.store.sessionDir;
  const reuse = ctx.worktreeRoot !== undefined;
  const worktrees = timed(ctx.logger, "branch + worktree creation", () => {
    if (reuse) {
      // A persistent root may still have the candidate worktree attached to a
      // branch from an earlier run; free it before (re)creating this one.
      releaseWorktree(join(root, "worktrees", "candidate"));
    }
    // `-f`: a rerun in a reused root recreates the same branch name.
    gitIn(ctx.repoPath, ["branch", "-f", branch, baseSha]);
    return createWorktrees(ctx.repoPath, root, branch, baseSha, { reuse, keep: reuse });
  });
  ctx.logger.info("isolated baseline and candidate worktrees created", {
    base_sha: baseSha,
    branch,
    baseline_dir: worktrees.baselineDir,
    candidate_dir: worktrees.candidateDir,
    reused: reuse,
  });
  return { branch, baseSha, worktrees };
};

/** Host default: the Claude refactor session edits the candidate worktree. */
export const defaultRefactorStage: RefactorStage = async (ctx, input) => {
  const refactor = await timedAsync(ctx.logger, "refactor agent session", () =>
    runRefactor(input.candidate.worktrees.candidateDir, ctx.task, {
      logger: ctx.logger,
      sessionStore: ctx.sessionStore,
      limits: ctx.limits.sessions.refactor,
    }),
  );
  ctx.logger.info("Claude refactor agent completed", {});
  return {
    summary: refactor.summary,
    ...(refactor.dialogueId !== undefined ? { dialogueId: refactor.dialogueId } : {}),
  };
};

/** Host default: differential build + test execution and the verdict. */
export const defaultVerifyStage: VerifyStage = async (ctx, input) => {
  return runWorkflowVerification(verifyRequestOf(ctx, input));
};
hostVerificationStages.add(defaultVerifyStage);

/**
 * A verify stage variant for feedback repair rounds: identical to the
 * default, plus optional baseline-observation reuse. The caller is
 * responsible for the reuse guards (the coordinator checks them); the
 * pipeline itself re-validates and re-submits every artifact either way.
 */
export function verifyStageWithReuse(options: {
  reusedBaseline?: {
    readonly expectations: readonly import("./workflow-pipeline.js").ReusedExpectation[];
  };
}): VerifyStage {
  const verify: VerifyStage = async (ctx, input) => {
    const request = verifyRequestOf(ctx, input);
    return runWorkflowVerification({
      ...request,
      ...(options.reusedBaseline !== undefined
        ? { reusedBaseline: options.reusedBaseline }
        : {}),
    });
  };
  hostVerificationStages.add(verify);
  return verify;
}

/**
 * The optional exam rehearsal between the workflows and prepare stages. Runs
 * only for a self-driven exam whose actual base is the current HEAD; every
 * other combination is explained and skipped instead of rehearsing the wrong
 * commit. Failures surface as StageFailureError and are attributed to the
 * workflows stage (the caller's currentStage is still "workflows").
 */
async function runExamPrecheck(args: {
  readonly repoPath: string;
  readonly logger: E2ELogger;
  readonly limits: Limits;
  readonly host: HostPreflight;
  readonly project: ProjectDetection;
  readonly declared: DeclaredAgentResolution;
  /** A custom prepare stage does not declare its base commit, so HEAD may not be the run base. */
  readonly customPrepare: boolean;
  readonly precheckBaseSha?: string;
  readonly injections?: readonly InjectionSpec[];
}): Promise<void> {
  const { declared, logger, repoPath } = args;
  // 预检只对"自驱动考卷 + 实际 base 就是 HEAD"成立：
  //  - 声明式考卷（CTest/TestSpec）不走自驱动执行器，需另做预演路径；
  //  - prepare 若按配置的 baseSha 建基线（reuse 模式），HEAD 未必是它要用的
  //    提交——调用方通过 precheckBaseSha 显式声明 base，与 HEAD 一致才彩排。
  const selfDriven = declared.testResolution.workflow === null;
  const head = resolveHead(repoPath);
  // 修复轮与配置 reuse 会显式给出 base；自定义 prepare 没有声明 base
  // 时无法判断 HEAD 是否正确，保守跳过而不是彩排错的提交。
  const precheckBase = args.precheckBaseSha ?? (args.customPrepare ? null : head);
  if (!selfDriven || precheckBase === null || precheckBase !== head) {
    logger.warn("exam precheck skipped", {
      reason: !selfDriven
        ? "declarative exam (not self-driven)"
        : precheckBase === null
          ? "custom prepare stage does not declare its base commit"
          : "the run base differs from the current HEAD",
      base: precheckBase ?? "unknown",
      head,
    });
    return;
  }
  logger.phase("EXAM_PRECHECK");
  await precheckDeclaredExam({
    repoPath,
    host: args.host,
    project: args.project,
    limits: args.limits,
    logger,
    // 与声明集一一对应：归因与修复简报都按声明的 build id 定位。
    builds: declared.buildResolutions.map((resolution, index) => ({
      id: declared.declaredSet.builds[index]?.id ?? resolution.manifest.id,
      resolution,
    })),
    test: declared.testResolution,
    // 与真实验证同等的输入面：辅助材料与 --inject 文件一并落地，
    // 否则读材料的考卷会在预检里误报 ENOENT。
    ...(declared.materials.length > 0 ? { materials: declared.materials } : {}),
    ...(args.injections !== undefined && args.injections.length > 0 ? { injections: args.injections } : {}),
  });
}

/**
 * Copy judge material into both worktrees after the candidate commit. Returns
 * the injected path→hash map the verify stage reports as its pinned inputs;
 * the artifact and per-report log lines keep their original order.
 */
function injectJudgeMaterial(
  worktrees: WorktreePair,
  injections: readonly InjectionSpec[] | undefined,
  logger: E2ELogger,
): Map<string, IntegrityInput> {
  const injectedFiles = new Map<string, IntegrityInput>();
  if (injections === undefined || injections.length === 0) return injectedFiles;
  const reports = applyInjections(
    [worktrees.baselineDir, worktrees.candidateDir],
    injections,
  );
  logger.artifact("injections.json", { injections: reports });
  for (const report of reports) {
    for (const file of report.files) injectedFiles.set(file.path, { path: file.path, sha256: file.sha256 });
    logger.info("judge material injected", {
      source: report.source,
      dest: report.dest,
      worktree: report.worktree,
      files: report.files.length,
      pre_existing: report.preExisting.length,
    });
  }
  return injectedFiles;
}

interface ResultState {
  readonly store: SessionStore;
  readonly logger: E2ELogger;
  readonly declared: DeclaredAgentResolution | null;
  readonly verification: WorkflowVerificationOutcome | null;
  readonly refactorSummary: string;
  readonly refactorDialogueId: string | null;
  readonly workflowsDialogueId: string | null;
  readonly measuredPatch: PatchFacts | null;
  readonly provenance: StageProvenance;
}

function result(state: ResultState): Omit<StageFlowResult, "report"> {
  const { store, logger } = state;
  // Read the attribution back from the store instead of threading it through
  // locals: abort() persists synchronously, and this stays correct even for
  // aborts performed inside the verification pipeline.
  const failure = store.state === "ABORTED" ? store.failureReport() : null;
  return {
    store,
    state: store.state,
    refactorSummary: state.refactorSummary,
    refactorDialogueId: state.refactorDialogueId,
    workflowsDialogueId: state.workflowsDialogueId,
    patch: state.measuredPatch,
    declared: state.declared,
    verification: state.verification,
    provenance: state.provenance,
    failure,
    logDir: logger.runDir,
  };
}

async function measureStage<T>(logger: E2ELogger, name: RunStage, action: () => Promise<T>): Promise<T> {
  logger.progress({ type: "stage", name, action: "start" });
  let failed = true;
  try {
    const value = await action();
    failed = isHalt(value) || (typeof value === "object" && value !== null && "state" in value && value.state === "ABORTED");
    return value;
  } finally { logger.progress({ type: "stage", name, action: "end", failed }); }
}

/** First non-empty line of a stage summary, used as the commit subject. */
function firstSummaryLine(summary: string): string | null {
  return summary.split(/\r?\n/).find((line) => line.trim().length > 0) ?? null;
}

function now(): string {
  return new Date().toISOString();
}

/** Time one host-side stage; logs completion at info with duration_ms. */
function timed<R>(logger: E2ELogger, what: string, fn: () => R): R {
  const started = performance.now();
  const value = fn();
  logger.info(`${what} completed`, { duration_ms: Math.round(performance.now() - started) });
  return value;
}

async function timedAsync<T>(logger: E2ELogger, what: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const value = await fn();
  logger.info(`${what} completed`, { duration_ms: Math.round(performance.now() - started) });
  return value;
}

function gitIn(dir: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr ?? "").trim()}`);
  }
  return (result.stdout ?? "").trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

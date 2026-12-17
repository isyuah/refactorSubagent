import type { FailureReport } from "../artifacts/index.js";
import type { Orchestrator } from "../orchestrator/orchestrator.js";
import type { SessionStore } from "../orchestrator/store.js";
import type { WorkflowVerificationOutcome } from "./workflow-pipeline.js";
import type { StageContext, StageFailureAttribution, StageName } from "./stage-flow.js";

/**
 * Abort bookkeeping for the stage flow: the reason lookup the run journal
 * reads back from the store, the abort + durable attribution pair, and the
 * attribution derived from an abort the verification pipeline performed
 * itself. Kept outside stage-flow.ts so the composer stays a composition of
 * stages; every function here runs exactly where its call site in the run
 * flow did, preserving the order of store writes and log/artifact events.
 */

/**
 * The reason recorded for the ABORTED transition. The orchestrator stores it in
 * the session history; the run journal is written from it in the finally block,
 * so an abort that never goes through a logger call still explains itself.
 */
export function abortReason(store: SessionStore): string | null {
  for (let index = store.history.length - 1; index >= 0; index -= 1) {
    const entry = store.history[index];
    if (entry?.to === "ABORTED") {
      return entry.note.trim().length > 0 ? entry.note.trim() : null;
    }
  }
  return null;
}

/**
 * Abort the run and persist its structured attribution. The reason is journaled
 * once, from the store, in the finally block; the typed fields land in
 * artifacts/failure-report.json and the run dir's failure-report.json.
 */
export function abort(
  orch: Orchestrator,
  ctx: StageContext,
  stage: StageName,
  reason: string,
  attribution?: StageFailureAttribution,
): void {
  orch.abort(reason);
  persistFailureReport(ctx, stage, reason, {
    category: attribution?.category ?? "internal",
    component: attribution?.component ?? "stage-flow",
    retryable: attribution?.retryable ?? false,
    detail: attribution?.detail ?? {},
  });
}

/** Validate + durably store one failure attribution (session + run dir). */
export function persistFailureReport(
  ctx: StageContext,
  stage: StageName,
  reason: string,
  attribution: StageFailureAttribution,
): FailureReport {
  const report = ctx.store.saveFailureReport({
    kind: "failure-report",
    version: 1,
    stage,
    category: attribution.category,
    component: attribution.component,
    reason,
    retryable: attribution.retryable ?? false,
    detail: attribution.detail ?? {},
    at: now(),
  });
  ctx.logger.error("stage failure attributed", {
    stage: report.stage,
    category: report.category,
    component: report.component,
    retryable: report.retryable,
    reason: report.reason,
  });
  ctx.logger.artifact("failure-report.json", report);
  return report;
}

/**
 * Derive the attribution of an abort that the verification pipeline performed
 * directly on the store: prefer the attribution recorded at the exact abort
 * site; the legacy nullness heuristic only covers outcomes that predate it.
 */
export function verificationAbortAttribution(
  v: WorkflowVerificationOutcome,
): StageFailureAttribution {
  if (v.abortAttribution !== undefined) {
    return v.abortAttribution;
  }
  if (v.baselineBuild !== null && v.baselineBuild.status !== "pass") {
    return {
      category: "build",
      component: "build-workflow:baseline",
      retryable: true,
      detail: { status: v.baselineBuild.status, failure: v.baselineBuild.failure },
    };
  }
  if (v.candidateBuild !== null && v.candidateBuild.status !== "pass") {
    return {
      category: "build",
      component: "build-workflow:candidate",
      retryable: true,
      detail: { status: v.candidateBuild.status, failure: v.candidateBuild.failure },
    };
  }
  if (v.baseline === null) {
    return { category: "test", component: "test-workflow:baseline", retryable: true, detail: {} };
  }
  if (v.candidate === null) {
    return { category: "test", component: "test-workflow:candidate", retryable: true, detail: {} };
  }
  return {
    category: "internal",
    component: "workflow-verification",
    retryable: false,
    detail: { state: v.state },
  };
}

function now(): string {
  return new Date().toISOString();
}

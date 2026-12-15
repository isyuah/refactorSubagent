import type { HostPreflight, ProjectDetection } from "../artifacts/index.js";
import type { CheckResult, RunReport } from "../runtime/progress.js";
import type { PreparationView } from "../testing/types.js";
import { CliUsageError, parseCliArgs, RunTaskRequiredError } from "./args.js";
import { preview } from "./display.js";
import { cleanText } from "./terminal.js";

export const AGENT_HELP = {
  commands: [
    "agent preflight <repo>",
    "agent run <repo> --task <text> [--tests <plan> | --resume <session>] [run options]",
    "agent tests prepare <repo> --scope <text> [--out <parent>]",
    "agent tests review <repo> --from <plan>",
    "agent show <report_path> [field.path] [--offset N] [--limit N]",
  ],
  examples: ["comparison.checks.0", "failure", "feedback.rounds", "content.metadata.review.scenarios"],
};

/** Reuse the CLI input contract without ever starting an interactive session. */
export function parseAgentCommand(argv: readonly string[]) {
  const command = parseCliArgs(argv);
  if (command.kind === "preflight") return command;
  if (command.kind !== "run" && command.kind !== "tests") {
    throw new CliUsageError("Expected agent preflight, run, tests or show. See agent --help.");
  }
  if (command.configure || command.ui === "tui") throw new CliUsageError("agent requires non-interactive options");
  command.format = "json";
  command.noInteractive = true;
  command.color = false;
  if (command.kind === "run") command.progress = "off";
  return command;
}

export function agentError(cause: unknown, exitCode: number) {
  const message = cause instanceof RunTaskRequiredError ? "agent run requires --task <text>"
    : cause instanceof Error ? cause.message : String(cause);
  return { kind: "error", exit_code: exitCode, message: preview(cleanText(message), 480) };
}

export function agentPreflight(repo: string, host: HostPreflight, project: ProjectDetection) {
  return {
    kind: "preflight", repo, status: project.status, reason: project.reason,
    platform: host.platform, arch: host.arch, adapter: project.adapter,
    build_system: project.primary_build_system, source_count: project.source_files.length,
    tools: Object.keys(host.tools).filter(name => host.tools[name]!.available),
  };
}

function firstDifferences(checks: readonly CheckResult[]) {
  const differences = [];
  for (const [index, check] of checks.entries()) {
    if (check.matched) continue;
    differences.push({ index, name: preview(check.name, 100) });
    if (differences.length === 3) break;
  }
  return differences;
}

export function agentRun(report: RunReport, authoritative: boolean) {
  const { candidate, comparison, failure, feedback } = report;
  const reason = failure?.reason ?? report.abort_reason ?? report.decision_reason;
  return {
    kind: "run", session: report.session, state: report.state, verification_authoritative: authoritative,
    elapsed_ms: report.elapsed_ms, report_path: report.report_path,
    reason: reason && preview(reason, 320),
    finalization_error: report.finalization_error && preview(report.finalization_error, 240),
    failure: failure && { stage: failure.stage, category: failure.category, component: failure.component, retryable: failure.retryable },
    candidate: candidate && {
      branch: candidate.branch, base_sha: candidate.base_sha, commit_sha: candidate.commit_sha,
      file_count: candidate.changed_files.length, changed_files: candidate.changed_files.slice(0, 8),
    },
    comparison: comparison && {
      overall: comparison.overall, total: comparison.total, matched: comparison.matched, mismatched: comparison.mismatched,
      differences: firstDifferences(comparison.checks),
      errors: comparison.errors.slice(0, 2).map(message => preview(message, 160)),
      warnings: comparison.warnings?.slice(0, 2).map(message => preview(message, 160)),
    },
    feedback: feedback && { rounds: feedback.rounds.length, used: feedback.budget_used, stopped_because: feedback.stopped_because },
  };
}

export function agentPreparation(view: PreparationView, reportPath: string) {
  const { delivery, trial, analysis, review, base_sha } = view.content.metadata;
  return {
    kind: "test-preparation", session: view.session, status: trial.status, delivery, base_sha,
    trial_origin: view.trialOrigin, saved: view.saved, report_path: reportPath,
    scenarios: review?.scenarios.length ?? 0, observations: trial.observations.length,
    ctest_total: trial.ctest?.summary.total, strategy: analysis?.recommendation.strategy,
    limitations: analysis?.limitations.length, open_questions: analysis?.openQuestions.length,
    failure: trial.failure && { ...trial.failure, reason: preview(trial.failure.reason, 320) },
  };
}

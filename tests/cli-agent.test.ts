import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { showAgentReport } from "../src/cli/agent-show.js";
import { cliFixture } from "./helpers/cli-fixture.js";

const cli = join(import.meta.dir, "..", "scripts", "cli.ts");
const roots: string[] = [];

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "agent report-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function invoke(cwd: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 90_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(stderr).toBe("");
  expect(stdout.trim().split("\n")).toHaveLength(1);
  return { code, data: JSON.parse(stdout) };
}

describe("agent CLI", () => {
  test("missing input returns a structured usage error without a prompt", async () => {
    const { code, data } = await invoke(process.cwd(), cli, "agent", "run");
    expect(code).toBe(2);
    expect(data).toMatchObject({ kind: "error", exit_code: 2 });
    expect(data.message).toContain("--task");
  });

  test("a rejection links directly to both measured values in the durable report", async () => {
    const f = cliFixture("mismatch", tempRoot());
    const { code, data } = await invoke(f.repo, cli, "agent", ...f.args);
    expect(code).toBe(1);
    expect(data).toMatchObject({
      state: "REJECTED", verification_authoritative: true, finalization_error: null,
      candidate: { file_count: 1, changed_files: ["main.c"] },
      comparison: { total: 2, mismatched: 1, differences: [{ name: "函数返回值" }] },
    });
    expect(data.report).toBeUndefined();
    expect(data.comparison.checks).toBeUndefined();
    const index = data.comparison.differences[0].index;
    const detail = await invoke(f.repo, cli, "agent", "show", data.report_path, `comparison.checks.${index}`);
    expect(detail.code).toBe(0);
    expect(detail.data.value).toMatchObject({ name: "函数返回值", baseline: "1", candidate: "2" });
    const full = JSON.parse(readFileSync(data.report_path, "utf8"));
    expect(full.comparison.checks).toHaveLength(2);
    expect(f.original()).toBe("int value(void) { return 1; }\n");
  }, 120_000);

  test("aborted runs retain failure classification without suggesting a completed comparison", async () => {
    const f = cliFixture("abort", tempRoot());
    const { code, data } = await invoke(f.repo, cli, "agent", ...f.args);
    expect(code).toBe(1);
    expect(data).toMatchObject({ state: "ABORTED", candidate: null, comparison: null,
      failure: { stage: "workflows", category: "resolution" } });
    expect(data.reason).toContain("preset workflow source missing");
    expect(showAgentReport([data.report_path, "failure.category"])).toMatchObject({ value: "resolution" });
  }, 120_000);

  test("preparation returns a quiet summary and links to the complete plan and observations", async () => {
    const root = tempRoot();
    const helper = join(import.meta.dir, "helpers", "test-preparation-cli-replay.ts");
    const { code, data } = await invoke(root, helper, root, "agent");
    expect(code).toBe(0);
    expect(data).toMatchObject({ status: "pass", delivery: "complete", trial_origin: "current", observations: 2 });
    expect(data.report).toBeUndefined();
    expect(showAgentReport([data.report_path, "content.metadata.trial.observations.0.name"]))
      .toMatchObject({ value: "函数返回值" });
    const review = await invoke(root, cli, "agent", "tests", "review", JSON.parse(readFileSync(data.report_path, "utf8")).repo, "--from", data.saved);
    expect(review.data).toMatchObject({ status: "pass", trial_origin: "saved", saved: data.saved });
  }, 120_000);

  test("large list entries stay addressable and Unicode text pages do not lose characters", () => {
    const file = join(tempRoot(), "preparation.json");
    writeFileSync(file, JSON.stringify({ files: [{ content: "结果😀".repeat(2000) }, { content: "second" }] }));
    expect(showAgentReport([file, "files"])).toMatchObject({
      total: 2, next_offset: 1, items: [{ truncated: true, field: "files.0" }],
    });
    expect(showAgentReport([file, "files.0"])).toMatchObject({ fields: ["content"] });
    expect(showAgentReport([file, "files.0.content", "--offset", "2", "--limit", "2"]))
      .toMatchObject({ total: 6000, value: "😀结", next_offset: 4 });
    expect(showAgentReport([file, "files", "--offset", "1"]))
      .toMatchObject({ next_offset: null, items: [{ content: "second" }] });
    expect(() => showAgentReport([file, "files.5"])).toThrow(/No report field/);
    expect(() => showAgentReport([file, "files", "--limit", "0"])).toThrow(/positive integer/);
  });

  test("paging differences keeps the original indices for direct inspection", () => {
    const file = join(tempRoot(), "run-summary.json");
    const checks = Array.from({ length: 10 }, (_, i) => ({ name: `output-${i}`, matched: i % 2 === 0 }));
    writeFileSync(file, JSON.stringify({ comparison: { checks } }));
    expect(showAgentReport([file, "comparison.differences", "--offset", "3", "--limit", "1"]))
      .toMatchObject({ total: 5, items: [{ index: 7, name: "output-7" }], next_offset: 4 });
  });
});

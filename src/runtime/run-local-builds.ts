import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { curateBuildWorkflow, loadAliases } from "../workflow/curator.js";
import type { E2ELogger } from "./e2e-log.js";
import type { DeclaredAgentResolution } from "./stage-flow.js";

/**
 * Post-acceptance promotion of run-local build workflows. Extracted from the
 * stage flow because it is a cleanup concern: it only runs after the verdict
 * is ACCEPTED, never influences the verdict, and keeps its original order of
 * alias lookups, existence checks and curator calls.
 */

/** Promote run-local build workflows to the library after an accepted run. */
export async function promoteRunLocalBuilds(
  declared: DeclaredAgentResolution | null,
  repoRoot: string,
  logger: E2ELogger,
): Promise<void> {
  if (declared === null) return;
  const existingAliases = loadAliases(repoRoot).aliases;
  for (const build of declared.declaredSet.builds) {
    if (!build.run_local) continue;
    if ((build.materials?.length ?? 0) > 0) {
      logger.info(`keeping build '${build.id}' run-local: task-specific verification materials are not promoted`);
      continue;
    }
    if (existingAliases[build.id] !== undefined) continue; // already promoted
    const entry = join(repoRoot, build.entry);
    if (!existsSync(entry)) {
      logger.warn(`run-local build source missing, skip promotion: ${build.entry}`);
      continue;
    }
    try {
      const description = readDescriptionSidecar(entry);
      const result = await curateBuildWorkflow({
        repoRoot,
        entry,
        runLocalId: build.id,
        description,
      });
      logger.info(`promoted run-local build '${build.id}' -> '${result.libraryId}'`, {
        library_id: result.libraryId,
        revision: result.revision,
      });
    } catch (error) {
      logger.warn(`promotion failed for '${build.id}': ${errorMessage(error)}`);
    }
  }
}

function readDescriptionSidecar(entry: string): string {
  try {
    const parsed = JSON.parse(readFileSync(`${entry}.description.json`, "utf8")) as {
      description?: string;
    };
    return parsed.description ?? "";
  } catch {
    return "";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

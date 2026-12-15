import { readFileSync } from "node:fs";
import { CliUsageError, nextValue, parseNonNegativeInteger, parsePositiveInteger } from "./args.js";
import { preview } from "./display.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Select only fields actually present in the saved JSON, including numeric array indices. */
function select(root: unknown, path: string): unknown {
  let value = root;
  for (const key of path.split(".")) {
    if (!isRecord(value) || !Object.hasOwn(value, key)) throw new CliUsageError(`No report field '${path}'`);
    value = value[key];
  }
  return value;
}

const MAX_CHARS = 4096;

/** The compact response includes the first few differences. Continue that list using original check indices. */
function differenceIndex(report: unknown) {
  const checks = select(report, "comparison.checks");
  if (!Array.isArray(checks)) throw new CliUsageError("Expected comparison.checks to be an array");
  const differences = [];
  for (const [index, check] of checks.entries()) {
    if (!isRecord(check) || typeof check.matched !== "boolean" || typeof check.name !== "string") {
      throw new CliUsageError(`Invalid comparison.checks.${index}`);
    }
    if (!check.matched) differences.push({ index, name: preview(check.name, 100) });
  }
  return differences;
}

export function showAgentReport(args: readonly string[]) {
  const file = args[0];
  if (!file || file.startsWith("--")) throw new CliUsageError("agent show requires a report path");
  const field = args[1]?.startsWith("--") ? undefined : args[1];
  let offset = 0;
  let limit: number | undefined;
  for (let i = field === undefined ? 1 : 2; i < args.length; i++) {
    const option = args[i]!;
    if (option !== "--offset" && option !== "--limit") throw new CliUsageError(`Unknown show option '${option}'`);
    const value = nextValue(args, ++i, option);
    if (option === "--offset") offset = parseNonNegativeInteger(value, option);
    else limit = parsePositiveInteger(value, option);
  }

  const report: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(report) || Array.isArray(report)) throw new CliUsageError("Expected a JSON report object");
  if (field === undefined) return { fields: Object.keys(report) };
  const value = field === "comparison.differences" ? differenceIndex(report) : select(report, field);
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    let remaining = MAX_CHARS;
    for (let i = offset; i < value.length && items.length < Math.min(limit ?? 10, 50); i++) {
      const item: unknown = value[i];
      const size = JSON.stringify(item).length;
      if (size > remaining) {
        if (items.length) break;
        items.push({ truncated: true, field: `${field}.${i}` });
        break;
      }
      items.push(item);
      remaining -= size;
    }
    const next = offset + items.length;
    return { field, total: value.length, offset, next_offset: next < value.length ? next : null, items };
  }
  if (typeof value === "string") {
    const chars = Array.from(value);
    const end = offset + Math.min(limit ?? MAX_CHARS, MAX_CHARS);
    return { field, total: chars.length, offset, next_offset: end < chars.length ? end : null, value: chars.slice(offset, end).join("") };
  }
  if (isRecord(value) && JSON.stringify(value).length > MAX_CHARS) {
    return { field, truncated: true, fields: Object.keys(value) };
  }
  return { field, value };
}

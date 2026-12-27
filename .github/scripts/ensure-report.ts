/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  flagString,
  parseArgs,
  PLUGIN_ID,
  type TrialReport,
  writeJsonFile,
} from "./ci-lib.ts";

const args = parseArgs(process.argv.slice(2));
const reportPath = resolve(flagString(args, "report", { required: true })!);
const outcome = flagString(args, "outcome", { fallback: "failure" })!;
const platform = flagString(args, "platform", { fallback: process.platform })!;
const arch = flagString(args, "arch", { fallback: process.arch })!;
const kindValue = flagString(args, "kind", { fallback: "selftest" })!;
const kind: TrialReport["kind"] = kindValue === "store-check" || kindValue === "upgrade"
  ? kindValue
  : "selftest";
const version = flagString(args, "version", { fallback: "unknown" })!;
const now = new Date().toISOString();

let existing: TrialReport | undefined;
try {
  const parsed = JSON.parse(await readFile(reportPath, "utf8")) as TrialReport;
  if (
    parsed
    && parsed.schemaVersion === 1
    && (parsed.status === "passed" || parsed.status === "failed")
    && Array.isArray(parsed.checks)
  ) {
    existing = parsed;
  }
} catch {
  existing = undefined;
}

const expectedSuccess = outcome === "success";
if (!existing) {
  const fallback: TrialReport = {
    schemaVersion: 1,
    kind,
    status: "failed",
    pluginId: PLUGIN_ID,
    version,
    platform,
    arch,
    startedAt: now,
    finishedAt: now,
    checks: [{
      name: "工作流执行",
      status: "fail",
      detail: `验证脚本未生成有效报告，步骤结果为 ${outcome}`,
    }],
    error: "验证脚本未生成有效报告",
  };
  await writeJsonFile(reportPath, fallback);
  console.log(`已生成失败报告：${reportPath}`);
  if (expectedSuccess) process.exitCode = 1;
} else {
  if (!expectedSuccess && existing.status === "passed") {
    existing.status = "failed";
    existing.finishedAt = now;
    existing.error = `验证步骤结果为 ${outcome}，但报告标记为通过`;
    existing.checks.push({
      name: "工作流结果一致性",
      status: "fail",
      detail: existing.error,
    });
    await writeJsonFile(reportPath, existing);
  }
  if (expectedSuccess && existing.status !== "passed") {
    console.error(`验证报告状态为 ${existing.status}，但步骤结果为 success`);
    process.exitCode = 1;
  }
}

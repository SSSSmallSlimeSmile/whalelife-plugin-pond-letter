/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildCommunityCatalog,
  downloadVerifiedAsset,
  errorMessage,
  flagString,
  parseArgs,
  PLUGIN_ID,
  type StorePlan,
  type TrialReport,
  verifyPackageFile,
  writeJsonFile,
} from "./ci-lib.ts";
import { performCheck, runFreshTrial } from "./trial-runtime.ts";

const startedAt = new Date().toISOString();
const args = parseArgs(process.argv.slice(2));
const planFile = resolve(flagString(args, "plan", { required: true })!);
const platform = flagString(args, "platform", { required: true })!;
const arch = flagString(args, "arch", { required: true })!;
const whalelife = resolve(flagString(args, "whalelife", { required: true })!);
const reportPath = resolve(flagString(args, "report", { required: true })!);
const hostRef = flagString(args, "host-ref");
const work = await mkdtemp(join(tmpdir(), "pond-letter-store-"));
const report: TrialReport = {
  schemaVersion: 1,
  kind: "store-check",
  status: "failed",
  pluginId: PLUGIN_ID,
  version: "",
  ...(hostRef ? { hostRef } : {}),
  platform,
  arch,
  startedAt,
  finishedAt: startedAt,
  checks: [],
};

try {
  const plan = JSON.parse(await readFile(planFile, "utf8")) as StorePlan;
  if (plan.id !== PLUGIN_ID) throw new Error(`商店计划 ID 是 ${String(plan.id)}，期望 ${PLUGIN_ID}`);
  report.version = plan.version;
  const record = plan.records.find((item) => item.platform === platform && item.arch === arch);
  if (!record) throw new Error(`商店计划没有 ${platform}/${arch} 的 ${plan.version} 记录`);
  if (process.platform !== platform || process.arch !== arch) {
    throw new Error(`当前运行环境是 ${process.platform}/${process.arch}，与计划 ${platform}/${arch} 不一致`);
  }

  await performCheck(report, "下载并核对商店记录", async () => {
    const verified = await downloadVerifiedAsset({
      url: record.assetUrl,
      version: record.version,
      destination: join(work, `pond-letter-${record.version}.wlpkg.gz`),
      expectedSizeBytes: record.sizeBytes,
      expectedSha256: record.sha256,
      verifyReleaseMetadata: false,
    });
    const { destination: _destination, ...assetMetadata } = verified;
    report.metadata = { asset: assetMetadata };
    return `${verified.sizeBytes} 字节，SHA-256 ${verified.sha256}`;
  });

  const packagePath = join(work, `pond-letter-${record.version}.wlpkg.gz`);
  await performCheck(report, "独立解析并校验发行包", async () => {
    const verified = await verifyPackageFile(packagePath, {
      id: PLUGIN_ID,
      version: record.version,
    });
    return `${verified.fileCount} 个文件，${verified.totalPayloadBytes} 字节载荷`;
  });

  const catalogPath = join(work, "fresh-catalog.json");
  await performCheck(report, "准备临时商店目录", async () => {
    const catalog = buildCommunityCatalog({
      version: record.version,
      repository: plan.repository,
      installation: `${plan.repository}/blob/main/README.md`,
      description: "鱼塘来信公开商店已审核版本自动试装",
      releases: [{
        version: record.version,
        platform: record.platform,
        arch: record.arch,
        hostRange: record.hostRange,
        assetUrl: record.assetUrl,
        sizeBytes: record.sizeBytes,
        sha256: record.sha256,
      }],
    });
    await writeJsonFile(catalogPath, catalog);
    return "fresh-catalog.json";
  });

  await runFreshTrial({
    whalelife,
    catalog: catalogPath,
    version: record.version,
    report,
  });
  report.status = report.checks.some((check) => check.status === "fail") ? "failed" : "passed";
} catch (error) {
  report.status = "failed";
  report.error = errorMessage(error);
  if (!report.checks.some((check) => check.status === "fail")) {
    report.checks.push({ name: "商店试装流程", status: "fail", detail: report.error });
  }
} finally {
  try {
    await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    report.status = "failed";
    report.checks.push({ name: "清理本机临时文件", status: "fail", detail: errorMessage(error) });
  }
  report.finishedAt = new Date().toISOString();
  await writeJsonFile(reportPath, report);
}

console.log(JSON.stringify({
  status: report.status,
  pluginId: report.pluginId,
  version: report.version,
  platform,
  arch,
  checks: report.checks,
  report: reportPath,
}, null, 2));
if (report.status !== "passed") process.exitCode = 1;

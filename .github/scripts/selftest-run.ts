/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertStableVersion,
  assertHostRange,
  buildCommunityCatalog,
  compareVersions,
  downloadVerifiedAsset,
  errorMessage,
  fetchJson,
  flagBoolean,
  flagString,
  parseArgs,
  PLUGIN_ID,
  type ReleaseSpec,
  type TrialReport,
  verifyPackageFile,
  writeJsonFile,
} from "./ci-lib.ts";
import { performCheck, runFreshTrial } from "./trial-runtime.ts";
import { runUpgradeTrial } from "./upgrade-trial.ts";

const PUBLIC_CATALOG = "https://raw.githubusercontent.com/iinukami/whalelife/main/market/catalog.json";

interface CatalogReleaseRecord extends ReleaseSpec {
  dependencies?: Record<string, string>;
}

function catalogEntry(catalog: unknown, id: string): Record<string, unknown> {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    throw new Error("公开目录格式无效");
  }
  const community = (catalog as Record<string, unknown>).community;
  if (!Array.isArray(community)) throw new Error("公开目录缺少 community 列表");
  const entry = community.find((item) => item && typeof item === "object"
    && (item as Record<string, unknown>).id === id);
  if (!entry || typeof entry !== "object") throw new Error(`公开目录没有 ${id}`);
  return entry as Record<string, unknown>;
}

function releaseRecord(value: unknown): CatalogReleaseRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("公开目录发行记录无效");
  const record = value as Record<string, unknown>;
  const version = assertStableVersion(String(record.version ?? ""), "旧版版本号");
  const hostRange = assertHostRange(String(record.hostRange ?? ""), "旧版宿主版本范围");
  const platform = String(record.platform ?? "");
  const arch = String(record.arch ?? "");
  const assetUrl = String(record.assetUrl ?? "");
  const sizeBytes = Number(record.sizeBytes);
  const sha256 = String(record.sha256 ?? "");
  if (!platform || !arch) throw new Error("旧版发行记录缺少平台或架构");
  if (!assetUrl.startsWith("https://")) throw new Error("旧版附件地址无效");
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) throw new Error("旧版附件大小无效");
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error("旧版附件 SHA-256 无效");
  return { version, platform, arch, hostRange, assetUrl, sizeBytes, sha256 };
}

function selectOldRelease(
  catalog: unknown,
  version: string,
  platform: string,
  arch: string,
  requested?: string,
): CatalogReleaseRecord {
  const entry = catalogEntry(catalog, PLUGIN_ID);
  const releases = Array.isArray(entry.verifiedReleases) ? entry.verifiedReleases : [];
  const candidates = releases
    .map(releaseRecord)
    .filter((release) => release.platform === platform && release.arch === arch)
    .filter((release) => requested ? release.version === requested : compareVersions(release.version, version) < 0)
    .sort((left, right) => compareVersions(right.version, left.version));
  if (!candidates.length) {
    throw new Error(
      requested
        ? `公开目录没有 ${PLUGIN_ID} ${requested} 的 ${platform}/${arch} 记录`
        : `公开目录没有低于 ${version} 的 ${platform}/${arch} 记录`,
    );
  }
  return candidates[0];
}

function parseExpectedSize(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error("expected-size-bytes 必须是正整数");
  return parsed;
}

const startedAt = new Date().toISOString();
const args = parseArgs(process.argv.slice(2));
const version = assertStableVersion(flagString(args, "version", { required: true })!, "插件版本号");
const whalelife = resolve(flagString(args, "whalelife", { required: true })!);
const reportPath = resolve(flagString(args, "report", { required: true })!);
const repositoryInput = flagString(args, "repository", {
  fallback: "xueheyezi/whalelife-plugin-pond-letter",
})!.replace(/\/$/, "");
const repository = repositoryInput.startsWith("https://github.com/")
  ? repositoryInput
  : `https://github.com/${repositoryInput}`;
const repositorySlug = repository.slice("https://github.com/".length);
const hostRef = flagString(args, "host-ref");
const runUpgrade = flagBoolean(args, "run-upgrade");
const oldVersionInput = flagString(args, "old-version");
const publicCatalogFile = flagString(args, "public-catalog-file");
const publicCatalogUrl = flagString(args, "public-catalog-url", { fallback: PUBLIC_CATALOG })!;
const expectedSizeBytes = parseExpectedSize(flagString(args, "expected-size-bytes"));
const expectedSha256 = flagString(args, "expected-sha256")?.toLowerCase();
const assetUrlInput = flagString(args, "asset-url");
const assetUrl = assetUrlInput
  ?? `https://github.com/${repositorySlug}/releases/download/v${version}/${PLUGIN_ID}-${version}.wlpkg.gz`;
const assetPrefix = `${repository}/releases/download/v${version}/`;
const work = await mkdtemp(join(tmpdir(), "pond-letter-selftest-"));
const report: TrialReport = {
  schemaVersion: 1,
  kind: "selftest",
  status: "failed",
  pluginId: PLUGIN_ID,
  version,
  ...(hostRef ? { hostRef } : {}),
  platform: process.platform,
  arch: process.arch,
  startedAt,
  finishedAt: startedAt,
  checks: [],
  metadata: { repository, assetUrl },
};

try {
  await performCheck(report, "确认候选附件来源", async () => {
    if (!assetUrl.startsWith(assetPrefix)) {
      throw new Error(`候选附件必须是当前仓库的 GitHub Release 直链：${assetPrefix}…`);
    }
    return assetUrl;
  });
  const newAssetPath = join(work, `${PLUGIN_ID}-${version}.wlpkg.gz`);
  await performCheck(report, "下载并核对候选附件", async () => {
    const asset = await downloadVerifiedAsset({
      url: assetUrl,
      version,
      destination: newAssetPath,
      ...(expectedSizeBytes !== undefined ? { expectedSizeBytes } : {}),
      ...(expectedSha256 ? { expectedSha256 } : {}),
      verifyReleaseMetadata: true,
      token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
    });
    const { destination: _destination, ...assetMetadata } = asset;
    report.metadata = { ...report.metadata, newAsset: assetMetadata };
    return `${asset.sizeBytes} 字节，SHA-256 ${asset.sha256}，来源 ${asset.metadataSource}`;
  });

  await performCheck(report, "独立解析候选发行包", async () => {
    const verified = await verifyPackageFile(newAssetPath, { id: PLUGIN_ID, version });
    return `${verified.fileCount} 个文件，${verified.totalPayloadBytes} 字节载荷`;
  });

  const newRelease: ReleaseSpec = {
    version,
    platform: process.platform,
    arch: process.arch,
    hostRange: "0.1.25",
    assetUrl,
    sizeBytes: Number((report.metadata?.newAsset as { sizeBytes?: unknown } | undefined)?.sizeBytes),
    sha256: String((report.metadata?.newAsset as { sha256?: unknown } | undefined)?.sha256 ?? ""),
  };
  if (!Number.isSafeInteger(newRelease.sizeBytes) || !/^[a-f0-9]{64}$/.test(newRelease.sha256)) {
    throw new Error("候选附件元数据不完整");
  }

  const freshCatalog = join(work, "fresh-catalog.json");
  await performCheck(report, "准备从零安装目录", async () => {
    await writeJsonFile(freshCatalog, buildCommunityCatalog({
      version,
      repository,
      installation: `${repository}/blob/main/README.md`,
      description: "鱼塘来信候选发行包自动试装",
      releases: [newRelease],
    }));
    return "fresh-catalog.json";
  });
  await runFreshTrial({
    whalelife,
    catalog: freshCatalog,
    version,
    report,
  });

  if (runUpgrade) {
    const publicCatalog = publicCatalogFile
      ? JSON.parse(await readFile(resolve(publicCatalogFile), "utf8")) as unknown
      : await fetchJson(publicCatalogUrl, { token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
    const oldRelease = selectOldRelease(
      publicCatalog,
      version,
      process.platform,
      process.arch,
      oldVersionInput,
    );
    const oldAssetPath = join(work, `${PLUGIN_ID}-${oldRelease.version}.wlpkg.gz`);
    await performCheck(report, "下载并核对旧版公开附件", async () => {
      const asset = await downloadVerifiedAsset({
        url: oldRelease.assetUrl,
        version: oldRelease.version,
        destination: oldAssetPath,
        expectedSizeBytes: oldRelease.sizeBytes,
        expectedSha256: oldRelease.sha256,
        verifyReleaseMetadata: false,
      });
      const { destination: _destination, ...assetMetadata } = asset;
      report.metadata = { ...report.metadata, oldAsset: assetMetadata };
      return `${oldRelease.version}，${asset.sizeBytes} 字节，SHA-256 ${asset.sha256}`;
    });
    await performCheck(report, "独立解析旧版发行包", async () => {
      const verified = await verifyPackageFile(oldAssetPath, {
        id: PLUGIN_ID,
        version: oldRelease.version,
      });
      return `${verified.fileCount} 个文件，${verified.totalPayloadBytes} 字节载荷`;
    });

    const oldCatalog = join(work, "old-catalog.json");
    const updateCatalog = join(work, "update-catalog.json");
    await performCheck(report, "准备旧版与升级目录", async () => {
      const common = {
        repository,
        installation: `${repository}/blob/main/README.md`,
        description: "鱼塘来信升级自动试装",
      };
      await writeJsonFile(oldCatalog, buildCommunityCatalog({
        ...common,
        version: oldRelease.version,
        releases: [oldRelease],
      }));
      await writeJsonFile(updateCatalog, buildCommunityCatalog({
        ...common,
        version,
        releases: [oldRelease, newRelease],
      }));
      return `${oldRelease.version} → ${version}`;
    });
    await runUpgradeTrial({
      whalelife,
      oldCatalog,
      updateCatalog,
      from: oldRelease.version,
      to: version,
      report,
    });
  } else {
    report.checks.push({
      name: "旧版升级试装",
      status: "skip",
      detail: "未启用 run_upgrade",
    });
  }

  report.status = report.checks.some((check) => check.status === "fail") ? "failed" : "passed";
} catch (error) {
  report.status = "failed";
  report.error = errorMessage(error);
  if (!report.checks.some((check) => check.status === "fail")) {
    report.checks.push({ name: "候选包试装流程", status: "fail", detail: report.error });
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
  platform: report.platform,
  arch: report.arch,
  checks: report.checks,
  report: reportPath,
}, null, 2));
if (report.status !== "passed") process.exitCode = 1;

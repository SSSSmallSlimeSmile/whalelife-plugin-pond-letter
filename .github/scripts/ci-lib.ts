/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gunzipSync } from "node:zlib";
import { WEB_ASSETS } from "../../src/web-assets.ts";

export const PLUGIN_ID = "pond-letter";
export const PLUGIN_TITLE = "鱼塘来信";
export const STABLE_VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const HOST_RANGE = /^(?:=|>=)?(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?: +(?:<|<=)(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8}))?$/;

// 0.1.x packages used a smaller set of web assets.
export const REQUIRED_DIST_FILES = [
  "BUILD.json",
  "LICENSE",
  "LICENSE-ADDITIONAL",
  "NOTICE.md",
  "README.md",
  "THIRD_PARTY_NOTICES.md",
  "index.ts",
  "main.js",
  "plugin.yaml",
  "web/app.js",
  "web/index.html",
  "web/style.css",
] as const;

const DESK_FILES = Object.keys(WEB_ASSETS).map((file) => "web/" + file);
const OPTIONAL_DIST_FILES = ["icon.png", "icon.svg", ...DESK_FILES] as const;
function checkWebAssets(manifest: PluginManifest, paths: readonly string[]) {
  if (/^0\.1\./.test(manifest.version)) return;
  const missing = DESK_FILES.filter((file) => !paths.includes(file));
  if (missing.length) throw new Error(`发行目录缺少界面文件：${missing.join("、")}`);
}
const ALLOWED_DIST_FILES = new Set<string>([...REQUIRED_DIST_FILES, ...OPTIONAL_DIST_FILES]);
const FORBIDDEN_DIRECTORIES = new Set([
  ".git",
  ".github",
  "backups",
  "config",
  "data",
  "logs",
  "node_modules",
  "scripts",
  "src",
  "tests",
]);
const FORBIDDEN_NAMES = [
  /^\.env(?:\.|$)/i,
  /^package(?:-lock)?\.json$/i,
  /^(?:pnpm-lock\.yaml|yarn\.lock)$/i,
  /^tsconfig(?:\.[^.]+)?\.json$/i,
  /^sanctions\.json$/i,
  /^(?:credentials?|cookies?|secrets?|tokens?)(?:\.(?:json|txt|ya?ml|sqlite|db))?$/i,
  /^(?:id_rsa|id_ecdsa|id_ed25519)$/i,
];
const FORBIDDEN_EXTENSIONS = [
  /\.(?:exe|dll|node|so(?:\.\d+)*|dylib)$/i,
  /\.(?:key|pem|pfx|p12|ppk|jks|kdbx)$/i,
  /\.(?:sqlite|sqlite3|db|log|map|tsbuildinfo|wlpkg\.gz)$/i,
];
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;

export interface PluginManifest {
  id: string;
  name: string;
  description: string;
  version: string;
  apiVersion?: string;
}

export interface PackageFileEntry {
  path: string;
  size: number;
  sha256: string;
}

export interface VerifiedPackage {
  id: string;
  version: string;
  fileCount: number;
  totalPayloadBytes: number;
  files: PackageFileEntry[];
}

export interface ReleaseSpec {
  version: string;
  platform: string;
  arch: string;
  hostRange: string;
  assetUrl: string;
  sizeBytes: number;
  sha256: string;
}

export interface CommunityCatalogOptions {
  version: string;
  name?: string;
  repository: string;
  installation: string;
  description: string;
  releases: ReleaseSpec[];
}

export interface StorePlanRecord extends ReleaseSpec {
  name: string;
  os: string;
}

export interface StorePlan {
  id: string;
  version: string;
  repository: string;
  records: StorePlanRecord[];
}

export interface AssetDownloadOptions {
  url: string;
  version: string;
  destination: string;
  expectedSizeBytes?: number;
  expectedSha256?: string;
  verifyReleaseMetadata?: boolean;
  token?: string;
}

export interface VerifiedAsset {
  url: string;
  name: string;
  version: string;
  sizeBytes: number;
  sha256: string;
  destination: string;
  metadataSource: "github-release" | "expected";
  remote?: {
    tag: string;
    assetName: string;
    sizeBytes: number;
    digest: string;
  };
}

export type CheckStatus = "pass" | "fail" | "skip";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail?: string;
  durationMs?: number;
}

export interface TrialReport {
  schemaVersion: 1;
  kind: "selftest" | "store-check" | "upgrade";
  status: "passed" | "failed";
  pluginId: string;
  version: string;
  hostRef?: string;
  platform: string;
  arch: string;
  startedAt: string;
  finishedAt: string;
  checks: CheckResult[];
  error?: string;
  metadata?: Record<string, unknown>;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function assertStableVersion(value: string, label = "版本号"): string {
  if (!STABLE_VERSION.test(value)) throw new Error(`${label}格式无效：${value}`);
  return value;
}

export function assertHostRange(value: string, label = "宿主版本范围"): string {
  if (!HOST_RANGE.test(value)) throw new Error(`${label}格式无效：${value}`);
  return value;
}

export function compareVersions(left: string, right: string): number {
  assertStableVersion(left, "左侧版本");
  assertStableVersion(right, "右侧版本");
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

function yamlScalar(text: string, key: string): string | undefined {
  const match = new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*$`, "m").exec(text);
  if (!match) return undefined;
  const raw = match[1].trim();
  if (!raw) return "";
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      throw new Error(`plugin.yaml 的 ${key} 引号格式无效`);
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  return raw.replace(/\s+#.*$/, "").trim();
}

export function parsePluginManifest(text: string): PluginManifest {
  const id = yamlScalar(text, "id") ?? "";
  const name = yamlScalar(text, "name") ?? "";
  const description = yamlScalar(text, "description") ?? "";
  const version = yamlScalar(text, "version") ?? "";
  const apiVersion = yamlScalar(text, "apiVersion");
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`plugin.yaml 的 ID 无效：${id || "(空)"}`);
  if (!name.trim()) throw new Error("plugin.yaml 缺少插件名称");
  if (!description.trim()) throw new Error("plugin.yaml 缺少插件说明");
  assertStableVersion(version, "plugin.yaml 版本号");
  return { id, name, description, version, ...(apiVersion ? { apiVersion } : {}) };
}

export function validateRelativePath(path: string): void {
  if (typeof path !== "string" || !path || path.length > 512) throw new Error(`文件路径无效：${String(path)}`);
  if (/[\u0000-\u001f\u007f]/.test(path) || path.includes("\\")) {
    throw new Error(`文件路径包含无效字符：${path}`);
  }
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw new Error(`文件路径必须是相对路径：${path}`);
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith(".") || part.includes(":"))) {
    throw new Error(`文件路径不安全或包含隐藏段：${path}`);
  }
}

export function assertPublishablePath(path: string): void {
  validateRelativePath(path);
  const parts = path.split("/");
  const blocked = parts.find((part) => FORBIDDEN_DIRECTORIES.has(part.toLowerCase()));
  if (blocked) throw new Error(`发行包包含禁止目录 ${blocked}：${path}`);
  const name = parts.at(-1) ?? "";
  if (FORBIDDEN_NAMES.some((pattern) => pattern.test(name))) {
    throw new Error(`发行包包含禁止文件：${path}`);
  }
  if (FORBIDDEN_EXTENSIONS.some((pattern) => pattern.test(name))) {
    throw new Error(`发行包包含禁止扩展名：${path}`);
  }
}

export function validateDistPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const path of paths) {
    assertPublishablePath(path);
    if (seen.has(path)) throw new Error(`发行目录包含重复文件：${path}`);
    seen.add(path);
  }
  const missing = REQUIRED_DIST_FILES.filter((path) => !seen.has(path));
  if (missing.length) throw new Error(`发行目录缺少必要文件：${missing.join("、")}`);
  const unexpected = [...seen].filter((path) => !ALLOWED_DIST_FILES.has(path));
  if (unexpected.length) throw new Error(`发行目录包含不应发布的文件：${unexpected.join("、")}`);
  return [...seen].sort();
}

function validatePackageEntries(entries: unknown): PackageFileEntry[] {
  if (!Array.isArray(entries) || !entries.length) throw new Error("发行包清单没有文件条目");
  const normalized: PackageFileEntry[] = [];
  const seen = new Set<string>();
  for (const value of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("发行包清单包含无效文件条目");
    }
    const entry = value as Record<string, unknown>;
    if (
      typeof entry.path !== "string"
      || typeof entry.size !== "number"
      || !Number.isSafeInteger(entry.size)
      || entry.size < 0
      || entry.size > 2 * 1024 ** 3
      || typeof entry.sha256 !== "string"
      || !/^[a-f0-9]{64}$/.test(entry.sha256)
    ) {
      throw new Error("发行包清单的文件路径、大小或 SHA-256 无效");
    }
    assertPublishablePath(entry.path);
    if (seen.has(entry.path)) throw new Error(`发行包清单包含重复文件：${entry.path}`);
    seen.add(entry.path);
    normalized.push({ path: entry.path, size: entry.size, sha256: entry.sha256 });
  }
  validateDistPaths(normalized.map((entry) => entry.path));
  return normalized;
}

function validateBuildMetadata(text: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("BUILD.json 不是有效的 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("BUILD.json 格式无效");
  }
  const packages = (parsed as Record<string, unknown>).packages;
  if (!Array.isArray(packages) || !packages.every((item) => typeof item === "string" && item)) {
    throw new Error("BUILD.json 的 packages 字段无效");
  }
}

function validatePluginBytes(
  bytes: Buffer,
  path: string,
  expected?: { id?: string; version?: string },
): PluginManifest {
  const text = bytes.toString("utf8");
  if (PRIVATE_KEY.test(text)) throw new Error(`发行包包含私钥标记：${path}`);
  if (path === "plugin.yaml") {
    const manifest = parsePluginManifest(text);
    if (expected?.id && manifest.id !== expected.id) {
      throw new Error(`plugin.yaml 的 ID 是 ${manifest.id}，期望 ${expected.id}`);
    }
    if (expected?.version && manifest.version !== expected.version) {
      throw new Error(`plugin.yaml 的版本是 ${manifest.version}，期望 ${expected.version}`);
    }
    return manifest;
  }
  if (path === "BUILD.json") validateBuildMetadata(text);
  return { id: "", name: "", description: "", version: "" };
}

export function verifyPackageBuffer(
  compressed: Buffer,
  expected: { id?: string; version?: string } = {},
): VerifiedPackage {
  const raw = gunzipSync(compressed);
  const breakAt = raw.indexOf(10);
  if (breakAt < 0) throw new Error("发行包没有 JSON 清单行");
  let header: unknown;
  try {
    header = JSON.parse(raw.subarray(0, breakAt).toString("utf8"));
  } catch {
    throw new Error("发行包清单不是有效的 JSON");
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) {
    throw new Error("发行包清单格式无效");
  }
  const record = header as Record<string, unknown>;
  if (record.format !== 1) throw new Error(`发行包清单 format 不是 1：${String(record.format)}`);
  const entries = validatePackageEntries(record.files);

  const problems: string[] = [];
  let at = breakAt + 1;
  let manifest: PluginManifest | undefined;
  for (const entry of entries) {
    if (at + entry.size > raw.length) {
      problems.push(`文件被截断：${entry.path}`);
      continue;
    }
    const bytes = raw.subarray(at, at + entry.size);
    at += entry.size;
    if (sha256Hex(bytes) !== entry.sha256) problems.push(`SHA-256 不符：${entry.path}`);
    try {
      const parsed = validatePluginBytes(bytes, entry.path, expected);
      if (entry.path === "plugin.yaml") manifest = parsed;
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  if (at !== raw.length) problems.push(`清单之后有多余字节：${raw.length - at}`);
  if (!manifest) problems.push("发行包缺少可解析的 plugin.yaml");
  else checkWebAssets(manifest, entries.map((entry) => entry.path));
  if (problems.length) throw new Error(`发行包校验失败：\n- ${problems.join("\n- ")}`);

  return {
    id: manifest!.id,
    version: manifest!.version,
    fileCount: entries.length,
    totalPayloadBytes: at - (breakAt + 1),
    files: entries,
  };
}

async function walkRegularFiles(root: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, path);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) throw new Error(`发行目录含符号链接：${path}`);
    if (stat.isDirectory()) {
      files.push(...await walkRegularFiles(root, path));
    } else if (stat.isFile()) {
      files.push(path);
    } else {
      throw new Error(`发行目录含特殊文件：${path}`);
    }
  }
  return files;
}

export async function verifyDistDirectory(
  distDirectory: string,
  rootDirectory?: string,
): Promise<VerifiedPackage & { directory: string }> {
  const dist = resolve(distDirectory);
  const paths = validateDistPaths(await walkRegularFiles(dist));
  let manifest: PluginManifest | undefined;
  for (const path of paths) {
    const bytes = await readFile(join(dist, ...path.split("/")));
    const parsed = validatePluginBytes(bytes, path, { id: PLUGIN_ID });
    if (path === "plugin.yaml") manifest = parsed;
  }
  if (!manifest) throw new Error("发行目录缺少 plugin.yaml");
  checkWebAssets(manifest, paths);

  if (rootDirectory) {
    const root = resolve(rootDirectory);
    const packageJson = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
      version?: unknown;
    };
    if (packageJson.version !== manifest.version) {
      throw new Error(`package.json 版本是 ${String(packageJson.version)}，plugin.yaml 是 ${manifest.version}`);
    }
    const lockPath = join(root, "package-lock.json");
    try {
      const lock = JSON.parse(await readFile(lockPath, "utf8")) as {
        version?: unknown;
        packages?: Record<string, { version?: unknown }>;
      };
      const lockVersion = lock.version ?? lock.packages?.[""]?.version;
      if (lockVersion !== manifest.version) {
        throw new Error(`package-lock.json 版本是 ${String(lockVersion)}，plugin.yaml 是 ${manifest.version}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  const files = await Promise.all(paths.map(async (path) => {
    const bytes = await readFile(join(dist, ...path.split("/")));
    return { path, size: bytes.byteLength, sha256: sha256Hex(bytes) };
  }));
  return {
    id: manifest.id,
    version: manifest.version,
    fileCount: files.length,
    totalPayloadBytes: files.reduce((total, file) => total + file.size, 0),
    files,
    directory: dist,
  };
}

export async function verifyPackageFile(
  file: string,
  expected: { id?: string; version?: string } = {},
): Promise<VerifiedPackage> {
  return verifyPackageBuffer(await readFile(file), expected);
}

function assertHttpUrl(value: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label}不是有效的 URL：${value}`);
  }
  if (url.protocol !== "https:") throw new Error(`${label}必须使用 HTTPS：${value}`);
  return url;
}

export function buildCommunityCatalog(options: CommunityCatalogOptions): Record<string, unknown> {
  assertStableVersion(options.version, "目录版本号");
  const repository = options.repository.replace(/\/$/, "");
  if (!/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error(`仓库地址无效：${options.repository}`);
  }
  if (!options.installation.startsWith("https://")) throw new Error("安装说明地址必须使用 HTTPS");
  if (!options.description.trim()) throw new Error("目录说明不能为空");
  if (!options.releases.length) throw new Error("目录至少需要一个发行记录");

  const seen = new Set<string>();
  const releases = options.releases.map((release) => {
    assertStableVersion(release.version, "发行版本");
    const key = `${release.version}:${release.platform}:${release.arch}:${release.hostRange}`;
    if (seen.has(key)) throw new Error(`目录包含重复发行记录：${key}`);
    seen.add(key);
    assertHostRange(release.hostRange, "宿主版本范围");
    assertHttpUrl(release.assetUrl, "附件地址");
    if (!Number.isSafeInteger(release.sizeBytes) || release.sizeBytes < 1 || release.sizeBytes > 2 * 1024 ** 3) {
      throw new Error("附件大小无效");
    }
    if (!/^[a-f0-9]{64}$/.test(release.sha256)) throw new Error("附件 SHA-256 无效");
    return {
      version: release.version,
      hostRange: release.hostRange,
      platform: release.platform,
      arch: release.arch,
      assetUrl: release.assetUrl,
      sizeBytes: release.sizeBytes,
      sha256: release.sha256,
      dependencies: {},
    };
  });

  return {
    official: [],
    community: [{
      id: PLUGIN_ID,
      name: options.name ?? PLUGIN_TITLE,
      version: options.version,
      description: options.description,
      repository,
      installation: options.installation,
      dependencies: [],
      verifiedReleases: releases,
    }],
  };
}

export function runnerFor(platform: string, arch: string): string {
  if (platform === "linux" && arch === "x64") return "ubuntu-latest";
  if (platform === "linux" && arch === "arm64") return "ubuntu-24.04-arm";
  if (platform === "win32" && arch === "x64") return "windows-latest";
  throw new Error(`商店记录使用当前工作流未支持的平台：${platform}/${arch}`);
}

export function buildStorePlan(catalog: unknown, id = PLUGIN_ID): StorePlan {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    throw new Error("公开商店目录格式无效");
  }
  const community = (catalog as Record<string, unknown>).community;
  if (!Array.isArray(community)) throw new Error("公开商店目录缺少 community 列表");
  const entry = community.find((item) => item && typeof item === "object"
    && (item as Record<string, unknown>).id === id) as Record<string, unknown> | undefined;
  if (!entry) throw new Error(`公开商店目录没有 ${id}`);
  const version = assertStableVersion(String(entry.version ?? ""), "商店当前版本");
  const repository = String(entry.repository ?? "");
  if (!repository.startsWith("https://github.com/")) throw new Error("商店仓库地址无效");
  const releases = Array.isArray(entry.verifiedReleases) ? entry.verifiedReleases : [];
  const records: StorePlanRecord[] = [];
  for (const value of releases) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const release = value as Record<string, unknown>;
    if (release.version !== version) continue;
    const platform = String(release.platform ?? "");
    const arch = String(release.arch ?? "");
    const hostRange = String(release.hostRange ?? "");
    const assetUrl = String(release.assetUrl ?? "");
    const sizeBytes = Number(release.sizeBytes);
    const sha256 = String(release.sha256 ?? "");
    assertHostRange(hostRange, `${platform}/${arch} 宿主版本范围`);
    assertHttpUrl(assetUrl, `${platform}/${arch} 附件地址`);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) throw new Error(`${platform}/${arch} 附件大小无效`);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`${platform}/${arch} 附件 SHA-256 无效`);
    records.push({
      name: `${platform}-${arch}`,
      os: runnerFor(platform, arch),
      version,
      platform,
      arch,
      hostRange,
      assetUrl,
      sizeBytes,
      sha256,
    });
  }
  if (!records.length) throw new Error(`公开商店目录没有 ${id} ${version} 的平台记录`);
  records.sort((left, right) => left.platform.localeCompare(right.platform) || left.arch.localeCompare(right.arch));
  const unique = new Set(records.map((record) => `${record.platform}/${record.arch}`));
  if (unique.size !== records.length) throw new Error("公开商店目录包含重复平台记录");
  return { id, version, repository, records };
}

export async function fetchJson(
  url: string,
  options: { token?: string; timeoutMs?: number } = {},
): Promise<unknown> {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    headers: {
      Accept: "application/json",
      "User-Agent": "whalelife-plugin-pond-letter-ci",
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`请求失败：HTTP ${response.status} ${url}`);
  return response.json();
}

function githubReleaseAsset(url: URL): {
  owner: string;
  repository: string;
  tag: string;
  assetName: string;
} | undefined {
  const match = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match) return undefined;
  return {
    owner: match[1],
    repository: match[2],
    tag: decodeURIComponent(match[3]),
    assetName: decodeURIComponent(match[4]),
  };
}

export async function downloadVerifiedAsset(options: AssetDownloadOptions): Promise<VerifiedAsset> {
  assertStableVersion(options.version, "附件版本");
  const url = assertHttpUrl(options.url, "附件地址");
  const name = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._+-]{0,180}\.wlpkg\.gz$/.test(name)) {
    throw new Error(`附件文件名无效：${name || "(空)"}`);
  }

  let expectedSize = options.expectedSizeBytes;
  let expectedSha256 = options.expectedSha256?.toLowerCase();
  if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new Error("期望 SHA-256 格式无效");
  }
  if (expectedSize !== undefined && (!Number.isSafeInteger(expectedSize) || expectedSize < 1)) {
    throw new Error("期望附件大小无效");
  }

  let metadataSource: VerifiedAsset["metadataSource"] = "expected";
  let remote: VerifiedAsset["remote"];
  if (options.verifyReleaseMetadata) {
    const github = githubReleaseAsset(url);
    if (!github) {
      if (expectedSize === undefined || !expectedSha256) {
        throw new Error("非 GitHub Release 附件必须同时提供期望大小和 SHA-256");
      }
    } else {
      if (github.tag !== `v${options.version}` && github.tag !== options.version) {
        throw new Error(`附件标签 ${github.tag} 与版本 ${options.version} 不一致`);
      }
      const release = await fetchJson(
        `https://api.github.com/repos/${github.owner}/${github.repository}/releases/tags/${encodeURIComponent(github.tag)}`,
        { token: options.token },
      ) as { assets?: Array<Record<string, unknown>> };
      const asset = release.assets?.find((item) => item.name === github.assetName);
      if (!asset) throw new Error(`GitHub Release 中没有附件 ${github.assetName}`);
      const size = Number(asset.size);
      const digest = typeof asset.digest === "string" ? asset.digest : "";
      if (!Number.isSafeInteger(size) || size < 1 || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
        throw new Error(`GitHub Release 元数据缺少 ${github.assetName} 的大小或 SHA-256`);
      }
      const remoteSize = size;
      const remoteSha = digest.slice("sha256:".length);
      if (expectedSize !== undefined && expectedSize !== remoteSize) {
        throw new Error(`期望大小 ${expectedSize} 与 GitHub Release 元数据 ${remoteSize} 不一致`);
      }
      if (expectedSha256 && expectedSha256 !== remoteSha) {
        throw new Error("期望 SHA-256 与 GitHub Release 元数据不一致");
      }
      expectedSize = remoteSize;
      expectedSha256 = remoteSha;
      metadataSource = "github-release";
      remote = { tag: github.tag, assetName: github.assetName, sizeBytes: remoteSize, digest };
    }
  }
  if (expectedSize === undefined || !expectedSha256) {
    throw new Error("缺少可信的附件大小或 SHA-256");
  }

  await mkdir(dirname(options.destination), { recursive: true });
  const response = await fetch(options.url, {
    redirect: "follow",
    signal: AbortSignal.timeout(600_000),
    headers: { Accept: "application/octet-stream", "User-Agent": "whalelife-plugin-pond-letter-ci" },
  });
  if (!response.ok || !response.body) throw new Error(`下载附件失败：HTTP ${response.status}`);

  const hash = createHash("sha256");
  let actualSize = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      actualSize += chunk.byteLength;
      hash.update(chunk);
      if (actualSize > expectedSize) {
        callback(new Error(`附件超过可信大小 ${expectedSize}`));
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body as never), meter, createWriteStream(options.destination, { flags: "w" }));
    const actualSha = hash.digest("hex");
    if (actualSize !== expectedSize) {
      throw new Error(`附件大小 ${actualSize} 与可信记录 ${expectedSize} 不一致`);
    }
    if (actualSha !== expectedSha256) {
      throw new Error(`附件 SHA-256 ${actualSha} 与可信记录 ${expectedSha256} 不一致`);
    }
    return {
      url: options.url,
      name,
      version: options.version,
      sizeBytes: actualSize,
      sha256: actualSha,
      destination: resolve(options.destination),
      metadataSource,
      ...(remote ? { remote } : {}),
    };
  } catch (error) {
    await unlink(options.destination).catch(() => {});
    throw error;
  }
}

export function parseArgs(argv: readonly string[]): {
  positional: string[];
  values: Map<string, string | true>;
} {
  const positional: string[] = [];
  const values = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) {
      positional.push(item);
      continue;
    }
    const key = item.slice(2);
    if (!key) throw new Error("无效的空参数");
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      values.set(key, true);
    } else {
      values.set(key, next);
      index += 1;
    }
  }
  return { positional, values };
}

export function flagString(
  args: ReturnType<typeof parseArgs>,
  name: string,
  options: { required?: boolean; fallback?: string } = {},
): string | undefined {
  const value = args.values.get(name);
  if (typeof value === "string" && value) return value;
  if (options.fallback !== undefined) return options.fallback;
  if (options.required) throw new Error(`缺少参数 --${name}`);
  return undefined;
}

export function flagBoolean(args: ReturnType<typeof parseArgs>, name: string, fallback = false): boolean {
  const value = args.values.get(name);
  if (value === undefined) return fallback;
  if (value === true || value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`参数 --${name} 必须是 true 或 false`);
}

export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

export async function appendGitHubOutput(values: Record<string, string>): Promise<void> {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const lines: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    const delimiter = `__POND_LETTER_${createHash("sha256").update(key + value).digest("hex").slice(0, 16)}__`;
    lines.push(`${key}<<${delimiter}`, value, delimiter);
  }
  await writeFile(file, lines.join("\n") + "\n", { encoding: "utf8", flag: "a" });
}

export function pathInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

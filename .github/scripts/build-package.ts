/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { spawnSync } from "node:child_process";
import { mkdir, readFile, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  errorMessage,
  flagString,
  parseArgs,
  pathInside,
  sha256Hex,
  verifyDistDirectory,
  verifyPackageFile,
  writeJsonFile,
} from "./ci-lib.ts";

try {
  const args = parseArgs(process.argv.slice(2));
  const whalelife = resolve(flagString(args, "whalelife", { required: true })!);
  const dist = resolve(flagString(args, "dist", { fallback: resolve(process.cwd(), "dist") })!);
  const output = resolve(flagString(args, "out", { fallback: resolve(process.cwd(), "release-output") })!);
  if (pathInside(dist, output)) throw new Error("发行包输出目录不能位于 dist 内");

  const distResult = await verifyDistDirectory(dist, process.cwd());
  const builder = join(whalelife, "tools", "build-community-package.mjs");
  await mkdir(output, { recursive: true });
  const expectedFile = join(output, `${distResult.id}-${distResult.version}.wlpkg.gz`);
  await unlink(expectedFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });

  const built = spawnSync(
    process.execPath,
    [builder, dist, output, "--from-dir"],
    { cwd: whalelife, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (built.error) throw built.error;
  if (built.status !== 0) {
    throw new Error(`官方打包器失败（退出码 ${built.status}）：${built.stderr.trim() || built.stdout.trim()}`);
  }
  let metadata: {
    id?: unknown;
    version?: unknown;
    filename?: unknown;
    sizeBytes?: unknown;
    sha256?: unknown;
    files?: unknown;
  };
  try {
    metadata = JSON.parse(built.stdout.trim()) as typeof metadata;
  } catch {
    throw new Error(`官方打包器没有输出有效 JSON：${built.stdout.slice(-500)}`);
  }
  const packageFile = join(output, String(metadata.filename ?? ""));
  if (
    metadata.id !== distResult.id
    || metadata.version !== distResult.version
    || metadata.filename !== `${distResult.id}-${distResult.version}.wlpkg.gz`
  ) {
    throw new Error(`官方打包器元数据与构建目录不一致：${JSON.stringify(metadata)}`);
  }
  const verified = await verifyPackageFile(packageFile, {
    id: distResult.id,
    version: distResult.version,
  });
  const actual = await stat(packageFile);
  if (metadata.sizeBytes !== actual.size) {
    throw new Error(`官方打包器大小 ${String(metadata.sizeBytes)} 与文件实际大小 ${actual.size} 不一致`);
  }
  if (metadata.sha256 !== sha256Hex(await readFile(packageFile))) {
    throw new Error("官方打包器 SHA-256 与发行包实际内容不一致");
  }
  const expectedPaths = distResult.files.map((file) => file.path).sort();
  const actualPaths = verified.files.map((file) => file.path).sort();
  const builtFiles = metadata.files;
  if (
    !Array.isArray(builtFiles)
    || builtFiles.length !== expectedPaths.length
    || builtFiles.some((path, index) => path !== expectedPaths[index])
    || actualPaths.some((path, index) => path !== expectedPaths[index])
  ) {
    throw new Error("官方打包器文件清单与 dist 不一致");
  }

  const result = {
    ...metadata,
    verification: {
      fileCount: verified.fileCount,
      totalPayloadBytes: verified.totalPayloadBytes,
      files: verified.files,
    },
  };
  await writeJsonFile(join(output, "package-metadata.json"), result);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`插件打包或校验失败：${errorMessage(error)}`);
  process.exitCode = 1;
}

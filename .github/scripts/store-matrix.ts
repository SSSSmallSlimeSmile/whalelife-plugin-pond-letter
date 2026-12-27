/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  appendGitHubOutput,
  buildStorePlan,
  errorMessage,
  fetchJson,
  flagString,
  parseArgs,
  writeJsonFile,
} from "./ci-lib.ts";

const PUBLIC_CATALOG = "https://raw.githubusercontent.com/iinukami/whalelife/main/market/catalog.json";

try {
  const args = parseArgs(process.argv.slice(2));
  const catalogFile = flagString(args, "catalog-file");
  const catalogUrl = flagString(args, "catalog-url", { fallback: PUBLIC_CATALOG })!;
  const output = resolve(flagString(args, "output", { required: true })!);
  const catalog = catalogFile
    ? JSON.parse(await readFile(resolve(catalogFile), "utf8")) as unknown
    : await fetchJson(catalogUrl, { token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN });
  const plan = buildStorePlan(catalog);
  const matrix = {
    include: plan.records.map((record) => ({
      name: record.name,
      os: record.os,
      platform: record.platform,
      arch: record.arch,
    })),
  };
  await writeJsonFile(output, plan);
  await appendGitHubOutput({
    version: plan.version,
    matrix: JSON.stringify(matrix),
  });
  console.log(JSON.stringify({
    ok: true,
    id: plan.id,
    version: plan.version,
    matrix,
    output,
  }, null, 2));
} catch (error) {
  console.error(`生成商店试装计划失败：${errorMessage(error)}`);
  process.exitCode = 1;
}

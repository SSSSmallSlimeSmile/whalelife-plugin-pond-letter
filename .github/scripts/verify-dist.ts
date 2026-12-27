/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { resolve } from "node:path";
import {
  errorMessage,
  flagString,
  parseArgs,
  verifyDistDirectory,
} from "./ci-lib.ts";

try {
  const args = parseArgs(process.argv.slice(2));
  const root = resolve(flagString(args, "root", { fallback: process.cwd() })!);
  const dist = resolve(flagString(args, "dist", { fallback: resolve(root, "dist") })!);
  const result = await verifyDistDirectory(dist, root);
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
} catch (error) {
  console.error(`发行目录校验失败：${errorMessage(error)}`);
  process.exitCode = 1;
}

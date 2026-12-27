/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { resolve } from "node:path";
import {
  errorMessage,
  flagString,
  parseArgs,
  PLUGIN_ID,
  verifyPackageFile,
} from "./ci-lib.ts";

try {
  const args = parseArgs(process.argv.slice(2));
  const file = args.positional[0] ?? flagString(args, "file");
  if (!file) throw new Error("用法：node verify-package.ts <包路径> [--id pond-letter] [--version <版本>]");
  const id = flagString(args, "id", { fallback: PLUGIN_ID });
  const version = flagString(args, "version");
  const result = await verifyPackageFile(resolve(file), { id, ...(version ? { version } : {}) });
  console.log(JSON.stringify({ ok: true, file: resolve(file), ...result }, null, 2));
} catch (error) {
  console.error(`发行包校验失败：${errorMessage(error)}`);
  process.exitCode = 1;
}

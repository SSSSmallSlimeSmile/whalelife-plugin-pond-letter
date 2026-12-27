/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/** Shared by the fixed host routes, local builder and distribution checks. */
export const WEB_ASSETS = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "compose.js": "text/javascript; charset=utf-8",
  "mailbox.js": "text/javascript; charset=utf-8",
  "reviews.js": "text/javascript; charset=utf-8",
  "desk.js": "text/javascript; charset=utf-8",
  "style.css": "text/css; charset=utf-8",
  "post-office.webp": "image/webp",
  "whale-stickers.webp": "image/webp",
  "fish-friends.webp": "image/webp",
} as const;

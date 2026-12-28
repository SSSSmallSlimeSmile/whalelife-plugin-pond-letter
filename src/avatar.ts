/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

/**
 * Raster-only avatar validation. Avatars travel inside signed friend letters as
 * "mime:base64" strings. Only PNG, JPEG and WebP are accepted — never SVG or any
 * text-based type that a browser could script. Every function here is pure so the
 * protocol, service and tests can share one definition.
 */

export type AvatarMime = "png" | "jpeg" | "webp";

export const MAX_AVATAR_BYTES = 8192;
export const MAX_AVATAR_DIMENSION = 128;
/** "jpeg:" (5) + base64 of MAX_AVATAR_BYTES (rounded up to a 4-char group). */
export const MAX_AVATAR_ENCODED_LENGTH = 5 + Math.ceil(MAX_AVATAR_BYTES / 3) * 4;

const AVATAR_PATTERN = /^(png|jpeg|webp):([A-Za-z0-9+/]+={0,2})$/;

function pngDimensions(bytes: Buffer): [number, number] | null {
  if (bytes.length < 33) return null;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!bytes.subarray(0, 8).equals(signature)) return null;
  if (bytes.readUInt32BE(8) !== 13) return null;
  if (bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
}

function jpegDimensions(bytes: Buffer): [number, number] | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    let markerAt = offset + 1;
    while (markerAt < bytes.length && bytes[markerAt] === 0xff) markerAt++;
    if (markerAt >= bytes.length) return null;
    const marker = bytes[markerAt];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset = markerAt + 1;
      continue;
    }
    // EOI or start of scan before any SOF: nothing decodable to measure.
    if (marker === 0xd9 || marker === 0xda) return null;
    if (markerAt + 3 > bytes.length) return null;
    const length = bytes.readUInt16BE(markerAt + 1);
    if (length < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (markerAt + 8 > bytes.length) return null;
      return [bytes.readUInt16BE(markerAt + 6), bytes.readUInt16BE(markerAt + 4)];
    }
    offset = markerAt + 1 + length;
  }
  return null;
}

function webpDimensions(bytes: Buffer): [number, number] | null {
  if (bytes.length < 30) return null;
  if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") return null;
  const fourcc = bytes.toString("latin1", 12, 16);
  if (fourcc === "VP8 ") {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  }
  if (fourcc === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
  }
  if (fourcc === "VP8X") {
    return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  }
  return null;
}

function dimensionsOf(mime: AvatarMime, bytes: Buffer): [number, number] | null {
  if (mime === "png") return pngDimensions(bytes);
  if (mime === "jpeg") return jpegDimensions(bytes);
  return webpDimensions(bytes);
}

/**
 * Validate and normalize an avatar. Returns the canonical "mime:base64" string
 * or throws with a user-facing message.
 */
export function validateAvatar(value: unknown): string {
  if (typeof value !== "string") throw new Error("头像数据无效");
  if (value.length > MAX_AVATAR_ENCODED_LENGTH) throw new Error("头像不能超过 8KB");
  const match = AVATAR_PATTERN.exec(value);
  if (!match) throw new Error("头像数据无效");
  const mime = match[1] as AvatarMime;
  const encoded = match[2];
  if (encoded.length % 4 !== 0) throw new Error("头像数据无效");
  const bytes = Buffer.from(encoded, "base64");
  // Canonical base64 only: rejects padding tricks and bits smuggled past the decoder.
  if (bytes.toString("base64") !== encoded) throw new Error("头像数据无效");
  if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) throw new Error("头像不能超过 8KB");
  const dims = dimensionsOf(mime, bytes);
  if (!dims) throw new Error("头像图片无效，仅支持 PNG、JPEG 或 WebP");
  const [width, height] = dims;
  if (width < 1 || height < 1 || width > MAX_AVATAR_DIMENSION || height > MAX_AVATAR_DIMENSION) {
    throw new Error(`头像尺寸不能超过 ${MAX_AVATAR_DIMENSION}×${MAX_AVATAR_DIMENSION}`);
  }
  return `${mime}:${encoded}`;
}

/** Like validateAvatar but returns undefined instead of throwing. */
export function tryValidateAvatar(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  try {
    return validateAvatar(value);
  } catch {
    return undefined;
  }
}

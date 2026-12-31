'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Atomically writes a file with restrictive permissions (`0600` file, `0700` parent dir).
 * @param {string} targetPath
 * @param {Buffer | string} content
 * @param {number} [fileMode=0o600]
 * @param {number} [dirMode=0o700]
 */
function writeFileAtomic(targetPath, content, fileMode = 0o600, dirMode = 0o700) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { mode: fileMode });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, fileMode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

/**
 * Reads a file as Buffer or returns null if ENOENT.
 * @param {string} filePath
 * @returns {Buffer | null}
 */
function readFileOrNull(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/**
 * Parses a JSON object safely; returns null if invalid or not a plain object.
 * @param {Buffer | string | null} raw
 * @returns {Record<string, any> | null}
 */
function parseJsonObjectOrNull(raw) {
  if (!raw) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : String(raw).trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Deterministically serializes an object with sorted keys recursively for comparison.
 * @param {unknown} value
 * @returns {string}
 */
function stableJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableJsonStringify(value[k])}`)
    .join(',')}}`;
}

module.exports = {
  parseJsonObjectOrNull,
  readFileOrNull,
  stableJsonStringify,
  writeFileAtomic,
};

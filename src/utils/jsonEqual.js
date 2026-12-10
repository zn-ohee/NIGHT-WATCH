'use strict';

/**
 * Canonical JSON string with recursively sorted object keys, so two payloads that
 * differ only in key order compare equal (duplicate) while any value difference
 * is detected (409 PAYLOAD_MISMATCH).
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(',')}}`;
}

function jsonEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}

module.exports = { canonicalJson, jsonEqual };

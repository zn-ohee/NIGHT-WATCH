'use strict';

const {
  EVENT_TYPES,
  MONEY_EVENT_TYPES,
  RAILS,
  SEGMENTS,
  AGE_BANDS,
  ENTRY_MODES,
  VERDICTS,
  RULE_DECISIONS,
  RULE_REASONS,
} = require('../constants/keywords');
const { parseDateOnly, parseDhakaTimestamp } = require('../utils/time');

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function hasField(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isStrictInt(val) {
  // Trap #3: booleans are NOT numbers; NaN/Infinity/floats are NOT integers.
  return typeof val === 'number' && Number.isFinite(val) && Math.floor(val) === val;
}

function fail(error, status = 400) {
  return { ok: false, status, error };
}

const OK = { ok: true };

function requirePresent(obj, key) {
  if (!hasField(obj, key) || obj[key] === null || obj[key] === undefined) {
    return fail('MISSING_FIELD');
  }
  return OK;
}

function requireString(obj, key, nonEmpty = false) {
  const pres = requirePresent(obj, key);
  if (!pres.ok) return pres;
  if (typeof obj[key] !== 'string') {
    return fail('INVALID_FIELD');
  }
  if (nonEmpty && obj[key].length === 0) {
    return fail('INVALID_FIELD');
  }
  return OK;
}

function requireInt(obj, key, minVal = null) {
  const pres = requirePresent(obj, key);
  if (!pres.ok) return pres;
  if (!isStrictInt(obj[key])) {
    return fail('INVALID_FIELD');
  }
  if (minVal !== null && obj[key] < minVal) {
    return fail('INVALID_FIELD');
  }
  return OK;
}

function requireBoolean(obj, key) {
  const pres = requirePresent(obj, key);
  if (!pres.ok) return pres;
  if (typeof obj[key] !== 'boolean') {
    return fail('INVALID_FIELD');
  }
  return OK;
}

function requireEnum(obj, key, allowedSet) {
  const strCheck = requireString(obj, key);
  if (!strCheck.ok) return strCheck;
  if (!allowedSet.has(obj[key])) {
    return fail('INVALID_FIELD');
  }
  return OK;
}

function requireTimestamp(obj, key) {
  const strCheck = requireString(obj, key);
  if (!strCheck.ok) return strCheck;
  if (!parseDhakaTimestamp(obj[key])) {
    return fail('INVALID_FIELD');
  }
  return OK;
}

function requirePlainObject(obj, key) {
  const pres = requirePresent(obj, key);
  if (!pres.ok) return pres;
  if (!isPlainObject(obj[key])) {
    return fail('INVALID_FIELD');
  }
  return OK;
}

function validateOptionalMemo(event) {
  if (hasField(event, 'memo') && event.memo !== null && event.memo !== undefined) {
    if (typeof event.memo !== 'string') {
      return fail('INVALID_FIELD');
    }
  }
  return OK;
}

function validateCustomerBlock(event) {
  const objCheck = requirePlainObject(event, 'customer');
  if (!objCheck.ok) return objCheck;
  const c = event.customer;

  const checks = [
    requireString(c, 'id'),
    requireEnum(c, 'segment', SEGMENTS),
    requireEnum(c, 'age_band', AGE_BANDS),
    requireInt(c, 'account_age_days', 0),
    requireInt(c, 'last_active_days', 0),
    requireInt(c, 'avg_monthly_out', 0),
    requireString(c, 'home_geo'),
  ];
  for (const res of checks) {
    if (!res.ok) return res;
  }
  return OK;
}

function validateCounterpartyBlock(event) {
  const objCheck = requirePlainObject(event, 'counterparty');
  if (!objCheck.ok) return objCheck;
  const cp = event.counterparty;

  const checks = [
    requireString(cp, 'account_id'),
    requireString(cp, 'bank'),
    requireString(cp, 'name'),
  ];
  for (const res of checks) {
    if (!res.ok) return res;
  }

  // Spec §7.6: counterparty.first_seen may be date (YYYY-MM-DD) or null, but the key itself is required.
  if (!hasField(cp, 'first_seen') || cp.first_seen === undefined) {
    return fail('MISSING_FIELD');
  }
  if (cp.first_seen !== null && !parseDateOnly(cp.first_seen)) {
    return fail('INVALID_FIELD');
  }

  return OK;
}

function validateBeneficiaryBlock(event) {
  const objCheck = requirePlainObject(event, 'beneficiary');
  if (!objCheck.ok) return objCheck;
  const b = event.beneficiary;

  const checks = [
    requireString(b, 'account_id'),
    requireString(b, 'bank'),
    requireString(b, 'name'),
  ];
  for (const res of checks) {
    if (!res.ok) return res;
  }
  return OK;
}

function validateMerchantBlock(event) {
  const objCheck = requirePlainObject(event, 'merchant');
  if (!objCheck.ok) return objCheck;
  const m = event.merchant;

  const checks = [
    requireString(m, 'id'),
    requireString(m, 'category'),
    requireString(m, 'country'),
  ];
  for (const res of checks) {
    if (!res.ok) return res;
  }
  return OK;
}

function validateRulesetBlock(parent, key) {
  const objCheck = requirePlainObject(parent, key);
  if (!objCheck.ok) return objCheck;
  const rs = parent[key];

  const verCheck = requireString(rs, 'version');
  if (!verCheck.ok) return verCheck;

  const defObjCheck = requirePlainObject(rs, 'default');
  if (!defObjCheck.ok) return defObjCheck;

  const defDecCheck = requireEnum(rs.default, 'decision', RULE_DECISIONS);
  if (!defDecCheck.ok) return defDecCheck;

  const defReasonCheck = requireEnum(rs.default, 'reason', RULE_REASONS);
  if (!defReasonCheck.ok) return defReasonCheck;

  const rulesPres = requirePresent(rs, 'rules');
  if (!rulesPres.ok) return rulesPres;
  if (!Array.isArray(rs.rules)) {
    return fail('INVALID_FIELD');
  }

  const seenIds = new Set();
  for (const rule of rs.rules) {
    if (!isPlainObject(rule)) {
      return fail('INVALID_FIELD');
    }
    const rChecks = [
      requireString(rule, 'id', true),
      requireInt(rule, 'priority'),
      requireBoolean(rule, 'enabled'),
      requireString(rule, 'text'),
    ];
    for (const res of rChecks) {
      if (!res.ok) return res;
    }
    if (seenIds.has(rule.id)) {
      return fail('INVALID_FIELD');
    }
    seenIds.add(rule.id);
  }

  return OK;
}

function validateConfigBlock(event) {
  const objCheck = requirePlainObject(event, 'config');
  if (!objCheck.ok) return objCheck;
  const cfg = event.config;

  const checks = [
    requireTimestamp(cfg, 'night_start'),
    requireTimestamp(cfg, 'night_end'),
    requireInt(cfg, 'hold_capacity_per_hour', 0),
    requireInt(cfg, 'gap_timeout_ms', 0),
  ];
  for (const res of checks) {
    if (!res.ok) return res;
  }

  const startTs = parseDhakaTimestamp(cfg.night_start);
  const endTs = parseDhakaTimestamp(cfg.night_end);
  if (endTs.epochMs < startTs.epochMs) {
    return fail('INVALID_FIELD');
  }

  const accPres = requirePresent(cfg, 'accounts');
  if (!accPres.ok) return accPres;
  if (!Array.isArray(cfg.accounts)) {
    return fail('INVALID_FIELD');
  }

  const seenAccountIds = new Set();
  for (const acc of cfg.accounts) {
    if (!isPlainObject(acc)) {
      return fail('INVALID_FIELD');
    }
    const aChecks = [
      requireString(acc, 'account_id', true),
      requireString(acc, 'customer_id', true),
      requireInt(acc, 'balance', 0),
    ];
    for (const res of aChecks) {
      if (!res.ok) return res;
    }
    if (seenAccountIds.has(acc.account_id)) {
      return fail('INVALID_FIELD');
    }
    seenAccountIds.add(acc.account_id);
  }

  return validateRulesetBlock(cfg, 'rules');
}

/**
 * Validates envelope and event-type-specific schema (stateless 400 checks).
 * Trap #5 strictly enforced: undocumented/extra JSON keys are silently ignored.
 */
function validateEventSchema(event) {
  if (!isPlainObject(event)) {
    return fail('MALFORMED_JSON');
  }

  // 1. Envelope presence checks first so missing required envelope fields report MISSING_FIELD
  const envelopePresence = [
    requirePresent(event, 'session_id'),
    requirePresent(event, 'seq'),
    requirePresent(event, 'type'),
    requirePresent(event, 'ts'),
    requirePresent(event, 'received_at'),
  ];
  for (const res of envelopePresence) {
    if (!res.ok) return res;
  }

  // 2. Check event.type before type-specific fields
  if (typeof event.type !== 'string') {
    return fail('INVALID_FIELD');
  }
  if (!EVENT_TYPES.has(event.type)) {
    return fail('UNKNOWN_TYPE');
  }

  // 3. Remaining envelope type/format checks
  const envelopeChecks = [
    requireString(event, 'session_id', event.type === 'SESSION_START'),
    requireInt(event, 'seq', 1),
    requireTimestamp(event, 'ts'),
    requireTimestamp(event, 'received_at'),
  ];
  for (const res of envelopeChecks) {
    if (!res.ok) return res;
  }

  if (event.type === 'SESSION_START' && event.seq !== 1) {
    return fail('INVALID_FIELD');
  }

  // 4. Per-event-type field checks (Problem Statement §7.3 - §7.7)
  const checks = [];
  switch (event.type) {
    case 'SESSION_START':
      checks.push(validateConfigBlock(event));
      break;

    case 'SESSION_END':
      break;

    case 'RULES_UPDATE':
      checks.push(validateRulesetBlock(event, 'rules'));
      break;

    case 'ANALYST_VERDICT':
      checks.push(
        requireInt(event, 'ref_seq', 1),
        requireEnum(event, 'verdict', VERDICTS)
      );
      break;

    case 'SIM_SWAP':
      checks.push(validateCustomerBlock(event));
      break;

    case 'LOGIN':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'device_id'),
        requireString(event, 'geo'),
        requireBoolean(event, 'success')
      );
      break;

    case 'DEVICE_CHANGE':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'old_device_id'),
        requireString(event, 'new_device_id')
      );
      break;

    case 'PASSWORD_RESET':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'device_id'),
        requireString(event, 'method')
      );
      break;

    case 'BENEFICIARY_ADD':
      checks.push(
        validateCustomerBlock(event),
        validateBeneficiaryBlock(event)
      );
      break;

    case 'TRANSFER':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'account_id'),
        requireInt(event, 'amount', 1),
        requireEnum(event, 'rail', RAILS),
        requireString(event, 'device_id'),
        requireString(event, 'geo'),
        validateCounterpartyBlock(event),
        validateOptionalMemo(event)
      );
      break;

    case 'MFS_CASHOUT':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'account_id'),
        requireInt(event, 'amount', 1),
        requireString(event, 'agent_id'),
        requireString(event, 'geo'),
        validateOptionalMemo(event)
      );
      break;

    case 'CARD_TXN':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'account_id'),
        requireInt(event, 'amount', 1),
        requireString(event, 'card_id'),
        validateMerchantBlock(event),
        requireEnum(event, 'entry_mode', ENTRY_MODES)
      );
      break;

    case 'BILL_PAY':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'account_id'),
        requireInt(event, 'amount', 1),
        requireString(event, 'biller_category')
      );
      break;

    case 'SALARY_CREDIT':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'account_id'),
        requireInt(event, 'amount', 1),
        requireString(event, 'source')
      );
      break;

    case 'REMITTANCE_IN':
      checks.push(
        validateCustomerBlock(event),
        requireString(event, 'account_id'),
        requireInt(event, 'amount', 1),
        requireString(event, 'source_country')
      );
      break;

    default:
      return fail('UNKNOWN_TYPE');
  }

  for (const res of checks) {
    if (!res.ok) return res;
  }

  return OK;
}

/**
 * Validates session existence (UNKNOWN_SESSION) and account existence (UNKNOWN_ACCOUNT)
 * against the active session store (Problem Statement §8.4).
 */
function validateSessionAndAccounts(event, session) {
  if (event.type !== 'SESSION_START') {
    if (!session) {
      return fail('UNKNOWN_SESSION');
    }
    if (MONEY_EVENT_TYPES.has(event.type)) {
      if (!session.accounts.has(event.account_id)) {
        return fail('UNKNOWN_ACCOUNT');
      }
      if (
        event.type === 'TRANSFER' &&
        event.rail === 'INTERNAL' &&
        !session.accounts.has(event.counterparty.account_id)
      ) {
        return fail('UNKNOWN_ACCOUNT');
      }
    }
  }

  return OK;
}

module.exports = {
  isPlainObject,
  isStrictInt,
  validateEventSchema,
  validateSessionAndAccounts,
};

'use strict';

const {
  MONEY_OUT_TYPES,
  EVENT_FIELD_KEYWORDS,
  BUILTIN_FACT_KEYWORDS,
  FEATURE_KEYWORDS,
} = require('../constants/keywords');
const { parseDateOnly, parseDhakaTimestamp } = require('../utils/time');

const OUTGOING_PAYMENT_TYPES = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];

/**
 * Safely reads a dotted path (e.g. "customer.id" or "counterparty.first_seen")
 * from an event object.
 * Spec §1.5:
 * - Absent or null -> null (missing)
 * - Empty string "" -> "" (present!)
 * - Array elements cannot be addressed
 * - Plain objects themselves are not primitive leaf values -> null
 */
function getObjectPath(obj, dottedPath) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return null;
  }
  const parts = dottedPath.split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) {
      return null;
    }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) {
      return null;
    }
    cur = cur[part];
  }
  if (cur === undefined || cur === null) {
    return null;
  }
  if (typeof cur === 'object') {
    return null;
  }
  return cur;
}

function getEventTsMs(event) {
  if (typeof event._tsMs === 'number') {
    return event._tsMs;
  }
  const parsed = parseDhakaTimestamp(event.ts);
  const ms = parsed ? parsed.epochMs : NaN;
  Object.defineProperty(event, '_tsMs', {
    value: ms,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return ms;
}

/**
 * Declarative specification of all 49 official history features in Rule Language §2.
 * Trap #2 strictly enforced: NO other features or windows exist.
 */
const FEATURE_DEFS = Object.create(null);

function defineFeature(name, spec) {
  FEATURE_DEFS[name] = {
    ...spec,
    typeSet: new Set(spec.types),
  };
}

// 1. f.agents_90m
defineFeature('f.agents_90m', {
  kind: 'distinct',
  key: 'account_id',
  types: ['MFS_CASHOUT'],
  windowMins: 90,
  includeCurrent: true,
  targetField: 'agent_id',
});

// 2. f.bills_20m
defineFeature('f.bills_20m', {
  kind: 'count',
  key: 'account_id',
  types: ['BILL_PAY'],
  windowMins: 20,
  includeCurrent: false,
});

// 3-5, 8. Card counts: f.card_30m, f.card_cnt_5m, f.card_count_10m, f.card_txn_15m
defineFeature('f.card_30m', {
  kind: 'count',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 30,
  includeCurrent: false,
});
defineFeature('f.card_cnt_5m', {
  kind: 'count',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 5,
  includeCurrent: false,
});
defineFeature('f.card_count_10m', {
  kind: 'count',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 10,
  includeCurrent: false,
});
defineFeature('f.card_txn_15m', {
  kind: 'count',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 15,
  includeCurrent: false,
});

// 6-7. Card max: f.card_max_120m (includeCurrent: true), f.card_max_30m (includeCurrent: false)
defineFeature('f.card_max_120m', {
  kind: 'max',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 120,
  includeCurrent: true,
  targetField: 'amount',
});
defineFeature('f.card_max_30m', {
  kind: 'max',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 30,
  includeCurrent: false,
  targetField: 'amount',
});

// 9. f.cash_count_60m (key: customer.id)
defineFeature('f.cash_count_60m', {
  kind: 'count',
  key: 'customer.id',
  types: ['MFS_CASHOUT'],
  windowMins: 60,
  includeCurrent: false,
});

// 10. f.cash_max_45m (key: account_id)
defineFeature('f.cash_max_45m', {
  kind: 'max',
  key: 'account_id',
  types: ['MFS_CASHOUT'],
  windowMins: 45,
  includeCurrent: false,
  targetField: 'amount',
});

// 11. f.cashouts_10m (key: account_id)
defineFeature('f.cashouts_10m', {
  kind: 'count',
  key: 'account_id',
  types: ['MFS_CASHOUT'],
  windowMins: 10,
  includeCurrent: false,
});

// 12. f.cp_senders_30m (includeCurrent: true)
defineFeature('f.cp_senders_30m', {
  kind: 'distinct',
  key: 'counterparty.account_id',
  types: ['TRANSFER'],
  windowMins: 30,
  includeCurrent: true,
  targetField: 'account_id',
});

// 13. f.cust_amt_60m
defineFeature('f.cust_amt_60m', {
  kind: 'sum',
  key: 'customer.id',
  types: ['TRANSFER', 'LOGIN'],
  windowMins: 60,
  includeCurrent: false,
  targetField: 'amount',
});

// 14. f.dev_big_60m
defineFeature('f.dev_big_60m', {
  kind: 'count',
  key: 'device_id',
  types: ['TRANSFER', 'MFS_CASHOUT'],
  windowMins: 60,
  includeCurrent: false,
  filter: (e) => typeof e.amount === 'number' && e.amount >= 10000,
});

// 15. f.dev_fail_30m
defineFeature('f.dev_fail_30m', {
  kind: 'count',
  key: 'device_id',
  types: ['LOGIN'],
  windowMins: 30,
  includeCurrent: false,
  filter: (e) => e.success === false,
});

// 16. f.dev_people_60m
defineFeature('f.dev_people_60m', {
  kind: 'distinct',
  key: 'device_id',
  types: ['LOGIN', 'TRANSFER'],
  windowMins: 60,
  includeCurrent: false,
  targetField: 'customer.id',
});

// 17. f.devices_60m
defineFeature('f.devices_60m', {
  kind: 'distinct',
  key: 'customer.id',
  types: ['LOGIN'],
  windowMins: 60,
  includeCurrent: false,
  targetField: 'device_id',
});

// 18-22. Failed logins: f.failed_25m and f.failed_logins_{20,30,45,60}m
defineFeature('f.failed_25m', {
  kind: 'count',
  key: 'customer.id',
  types: ['LOGIN'],
  windowMins: 25,
  includeCurrent: false,
  filter: (e) => e.success === false,
});
for (const n of [20, 30, 45, 60]) {
  defineFeature(`f.failed_logins_${n}m`, {
    kind: 'count',
    key: 'customer.id',
    types: ['LOGIN'],
    windowMins: n,
    includeCurrent: false,
    filter: (e) => e.success === false,
  });
}

// 23-25, 32. Latest earlier field values
defineFeature('f.last_memo', {
  kind: 'latest_field',
  key: 'account_id',
  types: ['TRANSFER'],
  targetField: 'memo',
});
defineFeature('f.last_out_memo', {
  kind: 'latest_field',
  key: 'account_id',
  types: ['TRANSFER', 'MFS_CASHOUT'],
  targetField: 'memo',
});
defineFeature('f.last_reset_method', {
  kind: 'latest_field',
  key: 'customer.id',
  types: ['PASSWORD_RESET'],
  targetField: 'method',
});
defineFeature('f.new_device', {
  kind: 'latest_field',
  key: 'customer.id',
  types: ['DEVICE_CHANGE'],
  targetField: 'new_device_id',
});

// 26-31. Minutes since latest earlier event
defineFeature('f.mins_since_device_change', {
  kind: 'mins_since',
  key: 'customer.id',
  types: ['DEVICE_CHANGE'],
});
defineFeature('f.mins_since_fail', {
  kind: 'mins_since',
  key: 'customer.id',
  types: ['LOGIN'],
  filter: (e) => e.success === false,
});
defineFeature('f.mins_since_login', {
  kind: 'mins_since',
  key: 'customer.id',
  types: ['LOGIN'],
  filter: (e) => e.success === true,
});
defineFeature('f.mins_since_out', {
  kind: 'mins_since',
  key: 'account_id',
  types: OUTGOING_PAYMENT_TYPES,
});
defineFeature('f.mins_since_reset', {
  kind: 'mins_since',
  key: 'customer.id',
  types: ['PASSWORD_RESET'],
});
defineFeature('f.mins_since_sim_swap', {
  kind: 'mins_since',
  key: 'customer.id',
  types: ['SIM_SWAP'],
});

// 33-38. Outgoing payment counts: f.out_cnt_60m and f.out_count_{10,15,20,25,30}m
defineFeature('f.out_cnt_60m', {
  kind: 'count',
  key: 'account_id',
  types: OUTGOING_PAYMENT_TYPES,
  windowMins: 60,
  includeCurrent: false,
});
for (const n of [10, 15, 20, 25, 30]) {
  defineFeature(`f.out_count_${n}m`, {
    kind: 'count',
    key: 'account_id',
    types: OUTGOING_PAYMENT_TYPES,
    windowMins: n,
    includeCurrent: false,
  });
}

// 39. f.out_new_sum_90m
defineFeature('f.out_new_sum_90m', {
  kind: 'sum',
  key: 'account_id',
  types: ['TRANSFER'],
  windowMins: 90,
  includeCurrent: false,
  targetField: 'amount',
  filter: (e) => getObjectPath(e, 'counterparty.first_seen') === null,
});

// 40-44. Outgoing payment sums: f.out_sum_30m_inc (includeCurrent: true) & f.out_sum_{15,30,60,90}m
defineFeature('f.out_sum_30m_inc', {
  kind: 'sum',
  key: 'account_id',
  types: OUTGOING_PAYMENT_TYPES,
  windowMins: 30,
  includeCurrent: true,
  targetField: 'amount',
});
for (const n of [15, 30, 60, 90]) {
  defineFeature(`f.out_sum_${n}m`, {
    kind: 'sum',
    key: 'account_id',
    types: OUTGOING_PAYMENT_TYPES,
    windowMins: n,
    includeCurrent: false,
    targetField: 'amount',
  });
}

// 45-47. Distinct senders to same counterparty
defineFeature('f.payers_60m', {
  kind: 'distinct',
  key: 'counterparty.account_id',
  types: ['TRANSFER'],
  windowMins: 60,
  includeCurrent: false,
  targetField: 'account_id',
});
defineFeature('f.senders_15m', {
  kind: 'distinct',
  key: 'counterparty.account_id',
  types: ['TRANSFER'],
  windowMins: 15,
  includeCurrent: true,
  targetField: 'account_id',
});
defineFeature('f.senders_to_cp_60m', {
  kind: 'distinct',
  key: 'counterparty.account_id',
  types: ['TRANSFER'],
  windowMins: 60,
  includeCurrent: true,
  targetField: 'account_id',
});

// 48. f.small_card_10m
defineFeature('f.small_card_10m', {
  kind: 'count',
  key: 'card_id',
  types: ['CARD_TXN'],
  windowMins: 10,
  includeCurrent: false,
  filter: (e) => typeof e.amount === 'number' && e.amount <= 100,
});

// 49. f.tr_max_60m
defineFeature('f.tr_max_60m', {
  kind: 'max',
  key: 'account_id',
  types: ['TRANSFER'],
  windowMins: 60,
  includeCurrent: false,
  targetField: 'amount',
});

/**
 * Computes one of the 8 built-in facts for `event` given `session`.
 * Returns null if missing or not applicable to this event type.
 */
function computeBuiltinFact(keyword, event, session) {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const isTransfer = event.type === 'TRANSFER';

  switch (keyword) {
    case 'account.balance': {
      if (!isMoneyOut) return null;
      const acc = session?.accounts?.get(event.account_id);
      if (!acc) return null;
      if (typeof acc.balance === 'bigint') {
        return acc.balance >= -9007199254740991n && acc.balance <= 9007199254740991n ? Number(acc.balance) : acc.balance;
      }
      return acc.balance;
    }

    case 'txn.hour': {
      if (!isMoneyOut) return null;
      const parsed = parseDhakaTimestamp(event.ts);
      return parsed ? parsed.hour : null;
    }

    case 'txn.geo_is_home': {
      if (!isMoneyOut) return null;
      const geo = getObjectPath(event, 'geo');
      const homeGeo = getObjectPath(event, 'customer.home_geo');
      if (typeof geo !== 'string' || typeof homeGeo !== 'string') {
        return null;
      }
      return geo === homeGeo;
    }

    case 'txn.amount_pct_of_monthly_avg': {
      if (!isMoneyOut) return null;
      const amount = getObjectPath(event, 'amount');
      const avgMonthlyOut = getObjectPath(event, 'customer.avg_monthly_out');
      if (typeof amount !== 'number' || typeof avgMonthlyOut !== 'number') {
        return null;
      }
      const denom = Math.max(1, avgMonthlyOut);
      // Exact floor integer math via BigInt so intermediate amount * 100 never overflows 53 bits
      return Number((BigInt(amount) * 100n) / BigInt(denom));
    }

    case 'counterparty.is_new': {
      if (!isTransfer) return null;
      if (!event.counterparty || typeof event.counterparty !== 'object') {
        return null;
      }
      return event.counterparty.first_seen === null;
    }

    case 'counterparty.first_seen_days': {
      if (!isTransfer) return null;
      const firstSeenStr = getObjectPath(event, 'counterparty.first_seen');
      if (typeof firstSeenStr !== 'string') return null;
      const tsParsed = parseDhakaTimestamp(event.ts);
      const fsParsed = parseDateOnly(firstSeenStr);
      if (!tsParsed || !fsParsed) return null;
      return Math.round(
        (tsParsed.dhakaDateMidnightMs - fsParsed.utcMidnightMs) / 86400000
      );
    }

    case 'counterparty.confirmed_fraud': {
      if (!isTransfer) return null;
      const cpAccId = getObjectPath(event, 'counterparty.account_id');
      if (typeof cpAccId !== 'string') return null;
      return Boolean(session?.confirmedFraudPayees?.has(cpAccId));
    }

    case 'counterparty.mins_since_beneficiary_add': {
      if (!isTransfer) return null;
      const custId = getObjectPath(event, 'customer.id');
      const cpAccId = getObjectPath(event, 'counterparty.account_id');
      if (custId === null || cpAccId === null) return null;

      const history = session?.history || [];
      const curTsMs = getEventTsMs(event);

      for (let i = history.length - 1; i >= 0; i--) {
        const past = history[i];
        if (
          past.type === 'BENEFICIARY_ADD' &&
          getObjectPath(past, 'customer.id') === custId &&
          getObjectPath(past, 'beneficiary.account_id') === cpAccId
        ) {
          const pastTsMs = getEventTsMs(past);
          return Math.floor((curTsMs - pastTsMs) / 60000);
        }
      }
      return null;
    }

    default:
      return null;
  }
}

/**
 * Computes one of the 49 official history features for `event` given `session`.
 * Rule Language §1.6:
 * - History is every valid, non-duplicate event already processed in seq order, whatever decision it got.
 * - If the current event has no value at the feature's key, the feature is missing (null).
 * - Window [t - W, t] includes both endpoints.
 * - Undefined features return null (Trap #2).
 */
function computeFeature(keyword, event, session) {
  const def = FEATURE_DEFS[keyword];
  if (!def) {
    return null;
  }

  // Rule Language §1.6 item 3: If the current event has no value at the feature's key, it is missing.
  const curKeyVal = getObjectPath(event, def.key);
  if (curKeyVal === null) {
    return null;
  }

  const history = session?.history || [];
  const curTsMs = getEventTsMs(event);

  if (def.kind === 'latest_field') {
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (!def.typeSet.has(past.type)) continue;
      if (getObjectPath(past, def.key) !== curKeyVal) continue;
      if (def.filter && !def.filter(past)) continue;
      // Found latest earlier matching event; return its target field (or null if missing/null on THAT event)
      return getObjectPath(past, def.targetField);
    }
    return null;
  }

  if (def.kind === 'mins_since') {
    for (let i = history.length - 1; i >= 0; i--) {
      const past = history[i];
      if (!def.typeSet.has(past.type)) continue;
      if (getObjectPath(past, def.key) !== curKeyVal) continue;
      if (def.filter && !def.filter(past)) continue;
      const pastTsMs = getEventTsMs(past);
      return Math.floor((curTsMs - pastTsMs) / 60000);
    }
    return null;
  }

  // Window-based aggregations: count, sum, max, distinct
  const minTsMs = curTsMs - def.windowMins * 60 * 1000;
  let count = 0;
  let sum = 0;
  let maxVal = null;
  const distinctSet = def.kind === 'distinct' ? new Set() : null;

  const inspectCandidate = (cand) => {
    if (!def.typeSet.has(cand.type)) return;
    if (getObjectPath(cand, def.key) !== curKeyVal) return;
    const candTsMs = getEventTsMs(cand);
    if (candTsMs < minTsMs || candTsMs > curTsMs) return;
    if (def.filter && !def.filter(cand)) return;

    switch (def.kind) {
      case 'count':
        count += 1;
        break;
      case 'sum': {
        const amt = getObjectPath(cand, def.targetField);
        if (typeof amt === 'number') {
          sum += amt;
        }
        break;
      }
      case 'max': {
        const amt = getObjectPath(cand, def.targetField);
        if (typeof amt === 'number') {
          if (maxVal === null || amt > maxVal) {
            maxVal = amt;
          }
        }
        break;
      }
      case 'distinct': {
        const val = getObjectPath(cand, def.targetField);
        if (val !== null) {
          // Rule Language §2: "(values of different types differ)"
          distinctSet.add(`${typeof val}:${JSON.stringify(val)}`);
        }
        break;
      }
      default:
        break;
    }
  };

  for (let i = 0; i < history.length; i++) {
    inspectCandidate(history[i]);
  }
  if (def.includeCurrent) {
    inspectCandidate(event);
  }

  switch (def.kind) {
    case 'count':
      return count;
    case 'sum':
      return sum;
    case 'max':
      return maxVal; // null (missing) if none
    case 'distinct':
      return distinctSet.size;
    default:
      return null;
  }
}

/**
 * Resolves ANY fact keyword against (event, session).
 * - Official `event.<path>` keyword -> field from current event (or null if absent/null)
 * - Official built-in fact -> computed built-in fact (or null if missing)
 * - Official `f.<name>` feature -> computed history feature (or null if missing)
 * - Anything NOT in the official Keyword Table -> null (Trap #2 strictly enforced)
 */
function resolveFact(keyword, event, session) {
  if (typeof keyword !== 'string') {
    return null;
  }
  if (EVENT_FIELD_KEYWORDS.has(keyword)) {
    const subPath = keyword.slice('event.'.length);
    return getObjectPath(event, subPath);
  }
  if (BUILTIN_FACT_KEYWORDS.has(keyword)) {
    return computeBuiltinFact(keyword, event, session);
  }
  if (FEATURE_KEYWORDS.has(keyword)) {
    return computeFeature(keyword, event, session);
  }
  // Undefined / unknown fact or unlisted window -> missing (null)
  return null;
}

/**
 * Creates a memoized per-event fact resolver and builds the `response.facts`
 * object for all enabled rules in a compiled ruleset (Problem Statement §8.2).
 */
function createFactResolver(event, session) {
  const cache = new Map();

  function get(keyword) {
    if (cache.has(keyword)) {
      return cache.get(keyword);
    }
    const val = resolveFact(keyword, event, session);
    cache.set(keyword, val);
    return val;
  }

  return { get };
}

module.exports = {
  FEATURE_DEFS,
  getObjectPath,
  computeBuiltinFact,
  computeFeature,
  resolveFact,
  createFactResolver,
};

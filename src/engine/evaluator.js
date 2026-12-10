'use strict';

const {
  BUILTIN_FACT_KEYWORDS,
  FEATURE_KEYWORDS,
} = require('../constants/keywords');
const { createFactResolver } = require('./facts');

const DECISION_SEVERITY = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

/**
 * Returns strict JSON type tag ('null' | 'boolean' | 'number' | 'string' | 'array' | 'object').
 * Trap #3: booleans are strictly 'boolean', NEVER 'number'.
 */
function getJsonType(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean') return 'boolean';
  if (typeof val === 'bigint') return 'number';
  if (typeof val === 'number') return Number.isFinite(val) ? 'number' : 'invalid';
  if (typeof val === 'string') return 'string';
  if (Array.isArray(val)) return 'array';
  if (typeof val === 'object') return 'object';
  return 'invalid';
}

/**
 * Compares two strings in strict ascending Unicode code-point order (Rule Language §1.2).
 */
function compareCodePoints(a, b) {
  if (a === b) return 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i);
    const cpB = b.codePointAt(j);
    if (cpA !== cpB) {
      return cpA - cpB;
    }
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Sorts enabled rules by priority ASC, then id in ascending Unicode code-point order.
 */
function getSortedEnabledRules(rules) {
  if (!Array.isArray(rules)) return [];
  return rules
    .filter((r) => r && r.enabled === true)
    .slice()
    .sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      return compareCodePoints(a.id, b.id);
    });
}

/**
 * Evaluates a single leaf condition { fact, op, value } strictly per Rule Language §1.4.
 * Trap #3 strictly enforced:
 * - Booleans are NOT numbers.
 * - For every operator except `is_missing`, if the fact is missing, null, or of a type
 *   the operator or value does not accept, the leaf returns FALSE — including `neq` and `not_in`.
 */
function evaluateLeaf(cond, resolver) {
  const { fact, op, value } = cond;
  const factVal = resolver.get(fact);
  const factType = getJsonType(factVal);

  if (op === 'is_missing') {
    return factType === 'null';
  }

  // Missing or non-primitive fact -> false for EVERY operator except is_missing
  if (
    factType !== 'string' &&
    factType !== 'number' &&
    factType !== 'boolean'
  ) {
    return false;
  }

  switch (op) {
    case 'eq':
    case 'neq': {
      const valType = getJsonType(value);
      if (
        (valType !== 'string' && valType !== 'number' && valType !== 'boolean') ||
        factType !== valType
      ) {
        return false;
      }
      const isEq =
        typeof factVal === 'bigint' || typeof value === 'bigint'
          ? (Number.isInteger(Number(factVal)) && Number.isInteger(Number(value))
              ? BigInt(factVal) === BigInt(value)
              : Number(factVal) === Number(value))
          : factVal === value;
      return op === 'eq' ? isEq : !isEq;
    }

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (factType !== 'number' || getJsonType(value) !== 'number') {
        return false;
      }
      if (op === 'gt') return factVal > value;
      if (op === 'gte') return factVal >= value;
      if (op === 'lt') return factVal < value;
      return factVal <= value;
    }

    case 'in':
    case 'not_in': {
      if (!Array.isArray(value)) {
        return false;
      }
      let found = false;
      for (let i = 0; i < value.length; i++) {
        const el = value[i];
        const elType = getJsonType(el);
        if (elType === factType && el === factVal) {
          found = true;
          break;
        }
      }
      return op === 'in' ? found : !found;
    }

    case 'contains_any': {
      if (factType !== 'string' || !Array.isArray(value)) {
        return false;
      }
      for (let i = 0; i < value.length; i++) {
        if (typeof value[i] !== 'string') {
          return false;
        }
      }
      if (value.length === 0) {
        return false;
      }
      const normFact = factVal.normalize('NFC').toLowerCase();
      for (let i = 0; i < value.length; i++) {
        const normNeedle = value[i].normalize('NFC').toLowerCase();
        if (normFact.includes(normNeedle)) {
          return true;
        }
      }
      return false;
    }

    default:
      return false;
  }
}

/**
 * Evaluates a condition AST node ({ fact, op, value } | { all } | { any } | { not }).
 * Never throws; every condition evaluates strictly to boolean true or false.
 */
function evaluateCondition(cond, resolver) {
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) {
    return false;
  }

  if (Array.isArray(cond.all)) {
    for (let i = 0; i < cond.all.length; i++) {
      if (!evaluateCondition(cond.all[i], resolver)) {
        return false;
      }
    }
    return true; // Empty `all` is true (§1.3)
  }

  if (Array.isArray(cond.any)) {
    for (let i = 0; i < cond.any.length; i++) {
      if (evaluateCondition(cond.any[i], resolver)) {
        return true;
      }
    }
    return false; // Empty `any` is false (§1.3)
  }

  if (Object.prototype.hasOwnProperty.call(cond, 'not')) {
    return !evaluateCondition(cond.not, resolver);
  }

  if (typeof cond.fact === 'string' && typeof cond.op === 'string') {
    return evaluateLeaf(cond, resolver);
  }

  return false;
}

/**
 * Walks a condition AST depth-first left-to-right and records every official
 * built-in fact and feature keyword referenced (`event.*` and undefined names excluded).
 */
function collectRuleFactKeywords(cond, outSet) {
  if (!cond || typeof cond !== 'object' || Array.isArray(cond)) {
    return;
  }
  if (Array.isArray(cond.all)) {
    for (const child of cond.all) {
      collectRuleFactKeywords(child, outSet);
    }
    return;
  }
  if (Array.isArray(cond.any)) {
    for (const child of cond.any) {
      collectRuleFactKeywords(child, outSet);
    }
    return;
  }
  if (Object.prototype.hasOwnProperty.call(cond, 'not')) {
    collectRuleFactKeywords(cond.not, outSet);
    return;
  }
  if (typeof cond.fact === 'string') {
    if (
      BUILTIN_FACT_KEYWORDS.has(cond.fact) ||
      FEATURE_KEYWORDS.has(cond.fact)
    ) {
      outSet.add(cond.fact);
    }
  }
}

/**
 * Evaluates a compiled ruleset against (event, session) at Step 4 of the Decision Pipeline.
 *
 * Compiled ruleset shape:
 * {
 *   version: string,
 *   default: { decision: 'APPROVE'|'HOLD'|'DECLINE', reason: string },
 *   rules: [
 *     {
 *       id: string,
 *       priority: integer,
 *       enabled: boolean,
 *       when: condition,
 *       then: { decision, reason, freeze?: boolean },
 *       stop: boolean
 *     }
 *   ]
 * }
 */
function evaluateRuleset(compiledRuleset, event, session) {
  const resolver = createFactResolver(event, session);
  const defaultDecision = compiledRuleset?.default?.decision || 'APPROVE';
  const defaultReason = compiledRuleset?.default?.reason || 'NONE';

  const enabledRules = getSortedEnabledRules(compiledRuleset?.rules || []);

  // Problem Statement §8.2: Collect every built-in fact & feature that ANY enabled rule
  // of the live ruleset reads (not event.*, not disabled rules, not undefined names).
  const factKeys = new Set();
  for (const rule of enabledRules) {
    collectRuleFactKeywords(rule.when, factKeys);
  }
  const facts = {};
  for (const key of factKeys) {
    facts[key] = resolver.get(key);
  }

  // Evaluate enabled rules in priority / code-point order, honoring `stop`
  const matched = [];
  for (const rule of enabledRules) {
    if (evaluateCondition(rule.when, resolver)) {
      matched.push(rule);
      if (rule.stop === true) {
        break;
      }
    }
  }

  if (matched.length === 0) {
    return {
      decision: defaultDecision,
      reason_codes: [defaultReason],
      matched_rules: [],
      shouldFreeze: false,
      facts,
    };
  }

  const matched_rules = matched.map((r) => r.id);

  // Escalate decision by severity: DECLINE > HOLD > APPROVE
  let winningDecision = matched[0].then.decision;
  for (let i = 1; i < matched.length; i++) {
    const candDec = matched[i].then.decision;
    if (DECISION_SEVERITY[candDec] > DECISION_SEVERITY[winningDecision]) {
      winningDecision = candDec;
    }
  }

  // Collect reason codes ONLY from matched rules whose decision equals winningDecision
  // (omitting "NONE" when other reasons exist; ["NONE"] when nothing to report)
  const seenReasons = new Set();
  const reason_codes = [];
  for (const rule of matched) {
    if (rule.then.decision !== winningDecision) continue;
    const r = rule.then.reason;
    if (r && r !== 'NONE' && !seenReasons.has(r)) {
      seenReasons.add(r);
      reason_codes.push(r);
    }
  }
  if (reason_codes.length === 0) {
    reason_codes.push('NONE');
  }

  // Problem Statement §10.2 step 6: final decision is DECLINE and ANY matched DECLINE rule has freeze: true
  const shouldFreeze =
    winningDecision === 'DECLINE' &&
    matched.some(
      (r) => r.then.decision === 'DECLINE' && r.then.freeze === true
    );

  return {
    decision: winningDecision,
    reason_codes,
    matched_rules,
    shouldFreeze,
    facts,
  };
}

module.exports = {
  getJsonType,
  compareCodePoints,
  getSortedEnabledRules,
  evaluateLeaf,
  evaluateCondition,
  collectRuleFactKeywords,
  evaluateRuleset,
};

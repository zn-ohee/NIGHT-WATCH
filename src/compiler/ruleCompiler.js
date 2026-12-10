'use strict';

const {
  OPERATORS,
  RULE_DECISIONS,
  RULE_REASONS,
} = require('../constants/keywords');
const { parseRuleText } = require('./englishParser');
const { hasLlmKey, compileRulesWithLLM } = require('./llmCompiler');

// Memoization cache: rule.text -> { when, then, stop }
const compiledRuleCache = new Map();

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isValidScalarJsonValue(v) {
  return (
    v === null ||
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v) && Math.floor(v) === v)
  );
}

/**
 * Validates a condition AST recursively against Rule Language §1.1 - §1.4.
 */
function isValidConditionAst(cond, depth = 0) {
  if (depth > 12 || !isPlainObject(cond)) {
    return false;
  }

  const keys = Object.keys(cond);
  if (keys.length === 1 && keys[0] === 'all') {
    if (!Array.isArray(cond.all)) return false;
    return cond.all.every((c) => isValidConditionAst(c, depth + 1));
  }

  if (keys.length === 1 && keys[0] === 'any') {
    if (!Array.isArray(cond.any)) return false;
    return cond.any.every((c) => isValidConditionAst(c, depth + 1));
  }

  if (keys.length === 1 && keys[0] === 'not') {
    return isValidConditionAst(cond.not, depth + 1);
  }

  // Leaf: { fact, op, value } (for is_missing, value may be omitted or any value, normalized to null)
  if (typeof cond.fact !== 'string' || cond.fact.length === 0) {
    return false;
  }
  if (typeof cond.op !== 'string' || !OPERATORS.has(cond.op)) {
    return false;
  }

  if (cond.op === 'is_missing') {
    if (!Object.prototype.hasOwnProperty.call(cond, 'value')) {
      cond.value = null;
    }
    return true;
  }

  if (!Object.prototype.hasOwnProperty.call(cond, 'value')) {
    return false;
  }

  const val = cond.value;
  switch (cond.op) {
    case 'eq':
    case 'neq':
      return isValidScalarJsonValue(val);

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return typeof val === 'number' && Number.isFinite(val) && Math.floor(val) === val;

    case 'in':
    case 'not_in':
      return Array.isArray(val) && val.every(isValidScalarJsonValue);

    case 'contains_any':
      return Array.isArray(val) && val.every((el) => typeof el === 'string');

    default:
      return false;
  }
}

/**
 * Validates `{ when, then: { decision, reason, freeze? }, stop }` structure.
 */
function isValidCompiledRuleBody(body) {
  if (!isPlainObject(body)) return false;
  if (typeof body.stop !== 'boolean') return false;
  if (!isPlainObject(body.then)) return false;

  const { decision, reason, freeze } = body.then;
  if (!RULE_DECISIONS.has(decision)) return false;
  if (!RULE_REASONS.has(reason)) return false;

  if (freeze !== undefined) {
    if (typeof freeze !== 'boolean') return false;
    if (freeze === true && decision !== 'DECLINE') return false;
  }

  return isValidConditionAst(body.when, 0);
}

/**
 * Checks whether a condition AST contains any `__undefined__.*` placeholder fact.
 */
function containsUndefinedPlaceholder(cond) {
  if (!isPlainObject(cond)) return false;
  if (Array.isArray(cond.all)) return cond.all.some(containsUndefinedPlaceholder);
  if (Array.isArray(cond.any)) return cond.any.some(containsUndefinedPlaceholder);
  if (isPlainObject(cond.not)) return containsUndefinedPlaceholder(cond.not);
  return typeof cond.fact === 'string' && cond.fact.startsWith('__undefined__.');
}

/**
 * Compiles a complete raw ruleset `{ version, default, rules: [{ id, priority, enabled, text }] }`
 * into an executable compiled ruleset, or returns `{ ok: false, status: 422, error: 'COMPILATION_FAILED' }`
 * per Rule Language §1.8.
 */
async function compileRuleset(rawRuleset) {
  if (!rawRuleset || !Array.isArray(rawRuleset.rules)) {
    return { ok: false, status: 422, error: 'COMPILATION_FAILED' };
  }

  const compiledById = new Map();
  const needsLlmItems = [];

  for (const rule of rawRuleset.rules) {
    if (compiledRuleCache.has(rule.text)) {
      compiledById.set(rule.id, compiledRuleCache.get(rule.text));
      continue;
    }

    const parsed = parseRuleText(rule.text);
    if (parsed && isValidCompiledRuleBody(parsed)) {
      if (hasLlmKey() && containsUndefinedPlaceholder(parsed.when)) {
        // Cross-check with LLM if configured, keeping deterministic AST as fallback
        compiledById.set(rule.id, parsed);
        needsLlmItems.push({ id: rule.id, text: rule.text });
      } else {
        compiledRuleCache.set(rule.text, parsed);
        compiledById.set(rule.id, parsed);
      }
    } else if (hasLlmKey()) {
      needsLlmItems.push({ id: rule.id, text: rule.text });
    } else {
      return { ok: false, status: 422, error: 'COMPILATION_FAILED' };
    }
  }

  if (needsLlmItems.length > 0 && hasLlmKey()) {
    try {
      const llmResults = await compileRulesWithLLM(needsLlmItems);
      if (Array.isArray(llmResults)) {
        for (const item of llmResults) {
          if (!item || typeof item.id !== 'string') continue;
          const body = {
            when: item.when,
            then: item.then,
            stop: item.stop,
          };
          if (isValidCompiledRuleBody(body)) {
            const origRule = rawRuleset.rules.find((r) => r.id === item.id);
            if (origRule) {
              compiledRuleCache.set(origRule.text, body);
              compiledById.set(origRule.id, body);
            }
          }
        }
      }
    } catch (_err) {
      // Fallback to deterministic AST if already parsed; otherwise fails below with 422
    }
  }

  const compiledRules = [];
  for (const rule of rawRuleset.rules) {
    const body = compiledById.get(rule.id);
    if (!body || !isValidCompiledRuleBody(body)) {
      return { ok: false, status: 422, error: 'COMPILATION_FAILED' };
    }
    compiledRuleCache.set(rule.text, body);
    compiledRules.push({
      id: rule.id,
      priority: rule.priority,
      enabled: rule.enabled,
      when: body.when,
      then: {
        decision: body.then.decision,
        reason: body.then.reason,
        freeze: body.then.decision === 'DECLINE' ? Boolean(body.then.freeze) : false,
      },
      stop: body.stop,
    });
  }

  return {
    ok: true,
    compiledRuleset: {
      version: rawRuleset.version,
      default: {
        decision: rawRuleset.default.decision,
        reason: rawRuleset.default.reason,
      },
      rules: compiledRules,
    },
  };
}

function clearRuleCompilerCache() {
  compiledRuleCache.clear();
}

module.exports = {
  isValidConditionAst,
  isValidCompiledRuleBody,
  compileRuleset,
  clearRuleCompilerCache,
};

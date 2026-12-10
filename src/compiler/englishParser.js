'use strict';

const {
  RULE_DECISIONS,
  RULE_REASONS,
} = require('../constants/keywords');

const WORD_NUMBERS = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

/**
 * Replaces all double-quoted string literals `"..."` (supporting `\"` and `\\` escapes)
 * with tokens `__STR_0__`, `__STR_1__`, ... so quoted open-text values keep their exact
 * case, spacing, punctuation, and Bangla characters without interfering with grammar parsing.
 */
function maskQuotedStrings(rawText) {
  const strings = [];
  let out = '';
  let i = 0;
  while (i < rawText.length) {
    const ch = rawText[i];
    if (ch === '"') {
      let val = '';
      i += 1;
      let closed = false;
      while (i < rawText.length) {
        if (rawText[i] === '\\' && i + 1 < rawText.length) {
          val += rawText[i + 1];
          i += 2;
        } else if (rawText[i] === '"') {
          closed = true;
          i += 1;
          break;
        } else {
          val += rawText[i];
          i += 1;
        }
      }
      if (!closed) {
        return null; // Unclosed quote -> uncompilable
      }
      const idx = strings.length;
      strings.push(val);
      out += `__STR_${idx}__`;
    } else {
      out += ch;
      i += 1;
    }
  }
  return { masked: out, strings };
}

/**
 * Extracts outcome { decision, reason, freeze, stop } and isolates the condition clause
 * from a string-masked rule text (Rule Language §1.7, pages 7-8).
 */
function extractOutcomeAndCondition(maskedInput) {
  // Normalize curly quotes/apostrophes and whitespace outside quoted strings
  let text = maskedInput
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

  // 1. Stop flag (always said!)
  const stopTrueRe = /\b(?:don't|do\s+not)\s+check\s+any\s+further\s+rules\b/i;
  const stopFalseRe = /\bkeep\s+checking\s+the\s+rest\b/i;
  const hasStopTrue = stopTrueRe.test(text);
  const hasStopFalse = stopFalseRe.test(text);
  if ((hasStopTrue && hasStopFalse) || (!hasStopTrue && !hasStopFalse)) {
    return null;
  }
  const stop = hasStopTrue;

  // 2. Freeze flag
  const freeze = /\bfreeze\s+the\s+account\b/i.test(text);

  // 3. Reason code
  const reasonPatterns = [
    ['ACCOUNT_TAKEOVER', /\baccount\s+takeover\b/i],
    ['MULE_ACTIVITY', /\bmule\s+activity\b/i],
    ['SOCIAL_ENGINEERING_SCAM', /\bsocial\s+engineering\s+scam\b/i],
    ['CARD_TESTING', /\bcard\s+testing\b/i],
    ['DORMANT_REACTIVATION', /\bdormant\s+reactivation\b/i],
    ['NONE', /\bno\s+fraud\s+reason\b/i],
  ];
  let reason = null;
  for (const [code, re] of reasonPatterns) {
    if (re.test(text)) {
      if (reason !== null) return null; // Ambiguous multiple reasons
      reason = code;
    }
  }
  if (!reason || !RULE_REASONS.has(reason)) {
    return null;
  }

  // 4. Decision keyword
  const decMatches = [];
  if (/\bapprove\b/i.test(text)) decMatches.push('APPROVE');
  if (/\bhold\b/i.test(text)) decMatches.push('HOLD');
  if (/\bdecline\b/i.test(text)) decMatches.push('DECLINE');
  if (decMatches.length !== 1) {
    return null;
  }
  const decision = decMatches[0];
  if (!RULE_DECISIONS.has(decision)) {
    return null;
  }
  if (freeze && decision !== 'DECLINE') {
    return null; // Rule Language §1.2: freeze is only on DECLINE rules
  }

  // 5. Isolate pure condition text (handles outcome-first, outcome-last, 1 or 2 sentences)
  let condText = text;

  // Strip standalone trailing stop sentence, e.g. ". Once that matches, don't check any further rules."
  condText = condText.replace(
    /[.;]\s*(?:(?:once|when|if|after)\s+(?:that|this|it)\s+(?:matches|happens|holds),?\s*)?(?:then\s+)?(?:and\s+)?(?:(?:don't|do\s+not)\s+check\s+any\s+further\s+rules|keep\s+checking\s+the\s+rest)\.?\s*$/i,
    ''
  );

  // Check if outcome is stated FIRST: e.g. "Decline it as an account takeover and freeze the account when ..."
  const outcomeFirstRe =
    /^(?:we\s+|you\s+|always\s+)?(?:approve|hold|decline)\b[\s\S]*?\b(?:when|whenever|if)\s+([\s\S]+)$/i;
  const firstMatch = outcomeFirstRe.exec(condText);

  if (firstMatch) {
    condText = firstMatch[1];
    // Also strip any trailing stop clause if it remained attached by comma
    condText = condText.replace(
      /,?\s*(?:and\s+)?(?:(?:don't|do\s+not)\s+check\s+any\s+further\s+rules|keep\s+checking\s+the\s+rest)\.?\s*$/i,
      ''
    );
  } else {
    // Outcome is LAST: strip trailing outcome clause starting at ", then <dec>...", ". Then <dec>...", or ", <dec>..."
    condText = condText.replace(
      /(?:[,;.]\s*then\s+|[,;.]\s+|\s+then\s+)(?:we\s+|you\s+)?(?:approve|hold|decline)\b[\s\S]*$/i,
      ''
    );
    // Strip leading "If " / "When " / "Whenever "
    condText = condText.replace(/^(?:if|when|whenever)\s+/i, '');
  }

  condText = condText.replace(/[.]+$/, '').trim();
  if (!condText) {
    return null;
  }

  const thenObj = { decision, reason };
  if (decision === 'DECLINE' && freeze) {
    thenObj.freeze = true;
  } else if (decision === 'DECLINE') {
    thenObj.freeze = false;
  }

  return {
    condText,
    then: thenObj,
    stop,
  };
}

/**
 * Protects internal multi-word phrases containing "or", "and", or commas so top-level
 * logical clause splitters never split inside domain noun phrases or boundary operators.
 */
function protectInternalPhrases(str) {
  return (
    str
      // Protect "aged 60 or more" (enum "60+")
      .replace(/\baged\s+60\s+or\s+more\b/gi, 'aged_60_plus_enum')
      // Protect boundary operators "or more", "or less"
      .replace(/\bor\s+more\b/gi, '__OR_MORE__')
      .replace(/\bor\s+less\b/gi, '__OR_LESS__')
      // Protect "is missing or null"
      .replace(/\bis\s+missing\s+or\s+null\b/gi, 'is __MISSING_OR_NULL__')
      .replace(/\bmissing\s+or\s+null\b/gi, '__MISSING_OR_NULL__')
      // Protect ", ignoring case:" / ", ignoring case,"
      .replace(/,\s*ignoring\s+case\s*([:,]?)/gi, ' __IGNORING_CASE__$1')
      // Protect empty-list relative clauses ", which is never true" / ", which is always true"
      .replace(/,\s*which\s+is\s+(never|always)\s+(true|false)/gi, ' which_is_$1_$2')
      // Protect four-kind outgoing payments lists even when unparenthesized
      .replace(
        /\btransfers,\s*MFS\s+cash-?outs,\s*card\s+payments,?\s+or\s+bill\s+payments\b/gi,
        '__OUT_FOUR_KINDS__'
      )
      .replace(
        /\ba?\s*transfer,\s*MFS\s+cash-?out,\s*card\s+payment,?\s+or\s+bill\s+payment\b/gi,
        '__OUT_FOUR_KINDS__'
      )
      // Protect two-type feature phrases
      .replace(/\btransfers\s+or\s+logins\b/gi, '__TRANSFERS_OR_LOGINS__')
      .replace(/\blogins\s+or\s+transfers\b/gi, '__LOGINS_OR_TRANSFERS__')
      .replace(/\btransfers\s+or\s+MFS\s+cash-?outs\b/gi, '__TRANSFERS_OR_CASHOUTS__')
      .replace(/\bonline\s+or\s+at\s+a\s+point\s+of\s+sale\b/gi, '__ONLINE_OR_POS__')
      .replace(/\bcity\s+or\s+district\b/gi, 'city_or_district')
  );
}

function unprotectInternalPhrases(str) {
  return str
    .replace(/aged_60_plus_enum/g, 'aged 60 or more')
    .replace(/__OR_MORE__/g, 'or more')
    .replace(/__OR_LESS__/g, 'or less')
    .replace(/__MISSING_OR_NULL__/g, 'missing or null')
    .replace(/__IGNORING_CASE__/g, 'ignoring case')
    .replace(/which_is_(never|always)_(true|false)/g, 'which is $1 $2')
    .replace(
      /__OUT_FOUR_KINDS__/g,
      'transfers, MFS cash-outs, card payments or bill payments'
    )
    .replace(/__TRANSFERS_OR_LOGINS__/g, 'transfers or logins')
    .replace(/__LOGINS_OR_TRANSFERS__/g, 'logins or transfers')
    .replace(/__TRANSFERS_OR_CASHOUTS__/g, 'transfers or MFS cash-outs')
    .replace(/__ONLINE_OR_POS__/g, 'online or at a point of sale')
    .replace(/city_or_district/g, 'city or district');
}

/**
 * Finds all top-level split positions (outside parentheses) matching `separatorRegex` (global).
 */
function findTopLevelMatches(str, separatorRegex) {
  const parenMask = new Array(str.length).fill(0);
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '(') {
      depth += 1;
      parenMask[i] = depth;
    } else if (str[i] === ')') {
      parenMask[i] = depth;
      depth = Math.max(0, depth - 1);
    } else {
      parenMask[i] = depth;
    }
  }

  const matches = [];
  const re = new RegExp(separatorRegex.source, 'gi');
  let m;
  while ((m = re.exec(str)) !== null) {
    if (parenMask[m.index] === 0) {
      matches.push({ index: m.index, length: m[0].length, text: m[0] });
    }
  }
  return matches;
}

/**
 * Attempts to split `str` across top-level occurrences of `sepRegex` into 2+ valid
 * sub-conditions using `parseFn`, merging adjacent chunks when a separator belonged to
 * a value list (e.g. `is one of "A", "B", or "C"`) or nested `both ... and ...` / `either ... or ...`.
 */
function trySplitIntoConditions(str, sepRegex, parseFn, expectedCount = null) {
  const matches = findTopLevelMatches(str, sepRegex);
  if (matches.length === 0) {
    return null;
  }

  const rawAtoms = [];
  let last = 0;
  for (const m of matches) {
    rawAtoms.push({
      chunk: str.slice(last, m.index),
      sepAfter: m.text,
    });
    last = m.index + m.length;
  }
  rawAtoms.push({ chunk: str.slice(last), sepAfter: '' });

  // DP / backtracking segmentation of rawAtoms into >= 2 valid condition ASTs
  const n = rawAtoms.length;
  const memo = new Map();

  function joinRange(startIdx, endIdx) {
    let s = '';
    for (let k = startIdx; k <= endIdx; k++) {
      s += rawAtoms[k].chunk;
      if (k < endIdx) {
        s += rawAtoms[k].sepAfter;
      }
    }
    return s.trim();
  }

  function solve(idx, partsSoFar) {
    if (idx === n) {
      if (partsSoFar < 2) return null;
      if (expectedCount !== null && partsSoFar !== expectedCount) return null;
      return [];
    }
    if (expectedCount !== null && partsSoFar >= expectedCount) {
      return null;
    }

    const key = `${idx}:${partsSoFar}`;
    if (memo.has(key)) return memo.get(key);

    // Prefer shorter valid prefix first (greedy condition boundary), unless it spans entire string (0..n-1)
    for (let end = idx; end < n; end++) {
      if (idx === 0 && end === n - 1) {
        continue; // Must split into at least 2 parts
      }
      const candidateText = joinRange(idx, end);
      if (!candidateText) continue;
      const ast = parseFn(candidateText);
      if (ast) {
        const rest = solve(end + 1, partsSoFar + 1);
        if (rest !== null) {
          const ans = [ast, ...rest];
          memo.set(key, ans);
          return ans;
        }
      }
    }

    memo.set(key, null);
    return null;
  }

  return solve(0, 0);
}

/**
 * Strips leading discourse connectors from a condition clause.
 */
function cleanClausePrefix(s) {
  return s
    .trim()
    .replace(
      /^(?:on\s+top\s+of\s+(?:both|all)\s+of\s+(?:those|them),?\s*|on\s+top\s+of\s+that,?\s*|in\s+addition(?:\s+to\s+that)?,?\s*|furthermore,?\s*|moreover,?\s*|also,?\s*|that\s+)/i,
      ''
    )
    .trim();
}

// ============================================================================
// VALUE & ENUM RESOLUTION
// ============================================================================

const ENUM_LOOKUP = {
  'event.type': [
    ['MFS_CASHOUT', /^(?:an?\s+)?mfs\s+cash-?out$/i],
    ['BENEFICIARY_ADD', /^(?:a\s+)?beneficiary\s+add$/i],
    ['DEVICE_CHANGE', /^(?:a\s+)?device\s+change$/i],
    ['PASSWORD_RESET', /^(?:a\s+)?password\s+reset$/i],
    ['SIM_SWAP', /^(?:a\s+)?sim\s+swap$/i],
    ['CARD_TXN', /^(?:a\s+)?card\s+(?:payment|transaction|txn)$/i],
    ['BILL_PAY', /^(?:a\s+)?bill\s+payment$/i],
    ['SALARY_CREDIT', /^(?:a\s+)?salary\s+credit$/i],
    ['REMITTANCE_IN', /^(?:an?\s+)?incoming\s+remittance$/i],
    ['ANALYST_VERDICT', /^(?:an?\s+)?analyst\s+verdict$/i],
    ['TRANSFER', /^(?:a\s+)?transfer$/i],
    ['LOGIN', /^(?:a\s+)?login$/i],
  ],
  'event.rail': [
    ['NPSB', /\bnpsb\b/i],
    ['BEFTN', /\bbeftn\b/i],
    ['RTGS', /\brtgs\b/i],
    ['INTERNAL', /\b(?:internal|at\s+this\s+bank|within\s+(?:this|the)\s+bank)\b/i],
  ],
  'event.customer.segment': [
    ['EXPAT_FAMILY', /\bexpat[_\s]+famil(?:y|ies)\b/i],
    ['STUDENT', /\bstudents?\b/i],
    ['SALARIED', /\bsalaried(?:\s+customers?)?\b/i],
    ['BUSINESS', /\bbusiness(?:\s+customers?)?\b/i],
    ['ELDERLY', /\belderly(?:\s+customers?)?\b/i],
    ['GENERAL', /\bgeneral(?:\s+customers?)?\b/i],
  ],
  'event.customer.age_band': [
    ['18-25', /\b18(?:\s*-\s*|\s+to\s+)25\b/i],
    ['26-35', /\b26(?:\s*-\s*|\s+to\s+)35\b/i],
    ['36-45', /\b36(?:\s*-\s*|\s+to\s+)45\b/i],
    ['46-59', /\b46(?:\s*-\s*|\s+to\s+)59\b/i],
    ['60+', /(?:60\+|\baged\s+60\s+or\s+more\b|\b60\s+or\s+(?:more|older)\b)/i],
  ],
  'event.entry_mode': [
    ['ONLINE', /\bonline\b/i],
    ['POS', /\b(?:pos|point\s+of\s+sale)\b/i],
  ],
  'event.verdict': [
    ['FRAUD', /\bfraud(?:ulent)?\b/i],
    ['LEGIT', /\blegit(?:imate)?\b/i],
  ],
};

/**
 * Parses a single scalar value expression (`rawVal`) with awareness of explicit type tags
 * ("the number 1", "the string __STR_0__", booleans, null, digits, quoted strings, and published enums).
 */
function parseScalarValue(rawVal, factKeyword, strings) {
  let s = unprotectInternalPhrases(rawVal)
    .trim()
    .replace(/^(?:equal\s+to|exactly)\s+/i, '')
    .replace(/[.;]+$/, '')
    .trim();

  // 1. Explicit type annotations (§1.7: "the number 1", "the string "7000"")
  let m = /^(?:the\s+)?(?:number|integer)\s+(-?\d+)(?:\s+(?:taka|minutes?|days?|times?))?$/i.exec(s);
  if (m) {
    return { ok: true, value: Number(m[1]) };
  }
  m = /^(?:the\s+)?string\s+__STR_(\d+)__$/i.exec(s);
  if (m) {
    return { ok: true, value: strings[Number(m[1])] };
  }
  m = /^(?:the\s+)?boolean\s+(true|false)$/i.exec(s);
  if (m) {
    return { ok: true, value: m[1].toLowerCase() === 'true' };
  }

  // 2. Quoted string literal
  m = /^__STR_(\d+)__$/.exec(s);
  if (m) {
    return { ok: true, value: strings[Number(m[1])] };
  }

  // 3. Booleans and null
  if (/^true$/i.test(s)) return { ok: true, value: true };
  if (/^false$/i.test(s)) return { ok: true, value: false };
  if (/^null$/i.test(s)) return { ok: true, value: null };

  // 4. Published enum plain-word resolution for known enum facts (check BEFORE bare digits for "60+"!)
  if (factKeyword && ENUM_LOOKUP[factKeyword]) {
    for (const [enumVal, re] of ENUM_LOOKUP[factKeyword]) {
      if (re.test(s)) {
        return { ok: true, value: enumVal };
      }
    }
  }

  // 5. Numeric literal (possibly followed by Taka / minutes / days / times / percent / %)
  m = /^(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?|hours?|events?|payments?))?$/i.exec(s);
  if (m) {
    return { ok: true, value: Number(m[1]) };
  }

  // 6. Fallback enum check across all enum tables if fact wasn't matched above
  for (const table of Object.values(ENUM_LOOKUP)) {
    for (const [enumVal, re] of table) {
      if (re.test(s) && s.length < 40) {
        return { ok: true, value: enumVal };
      }
    }
  }

  return { ok: false };
}

/**
 * Parses a list of values after `is one of`, `is none of`, or `contains any of these, ignoring case:`.
 */
function parseValueList(rawList, factKeyword, strings, requireStringsOnly = false) {
  const s = unprotectInternalPhrases(rawList).trim().replace(/[.;]+$/, '').trim();

  if (/\bempty\s+list\b/i.test(s)) {
    return { ok: true, value: [] };
  }

  // Split list elements on commas, " or ", " and ", " nor "
  const parts = s
    .replace(/^these\s*:\s*/i, '')
    .replace(/^the\s+following\s*:\s*/i, '')
    .replace(/^:\s*/, '')
    .split(/\s*(?:,\s*(?:or|and|nor)\s+|,\s+|\s+(?:or|and|nor)\s+)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (parts.length === 0) {
    return { ok: false };
  }

  const values = [];
  for (const part of parts) {
    const parsed = parseScalarValue(part, factKeyword, strings);
    if (!parsed.ok) {
      return { ok: false };
    }
    if (requireStringsOnly && typeof parsed.value !== 'string') {
      return { ok: false };
    }
    values.push(parsed.value);
  }
  return { ok: true, value: values };
}

// ============================================================================
// FACT KEYWORD IDENTIFICATION (All 93 Official Keywords + Undefined Trap #2)
// ============================================================================

/**
 * Maps a descriptive English noun/subject phrase (`rawSubject`) to one of the 93 official
 * Keyword Table entries, OR `'__undefined__.metric'` if it clearly describes an unlisted
 * metric or unlisted window (Rule Language §1.6 item 5 / Trap #2).
 */
function resolveSubjectKeyword(rawSubject) {
  const unprot = unprotectInternalPhrases(rawSubject).toLowerCase();
  const mentionsExclCurrent =
    /\b(?:current\s+(?:event|transfer|payment|transaction|cash-?out|one)\s+does\s+not\s+count|(?:not\s+counting|without\s+counting|excluding)\s+(?:this|the\s+current)(?:\s+(?:event|transfer|payment|transaction|cash-?out|one))?)\b/.test(
      unprot
    );
  const mentionsInclCurrent =
    !mentionsExclCurrent &&
    /\b(?:current\s+(?:event|transfer|payment|transaction|cash-?out|one)\s+(?:also\s+)?counts|(?:including|counting)\s+(?:this|the\s+current)(?:\s+(?:event|transfer|payment|transaction|cash-?out|one))?)\b/.test(
      unprot
    );

  const s = unprot
    .replace(/\([^)]*\)/g, ' ') // Remove clarifying parentheticals like "(transfers, MFS cash-outs, ...)"
    .replace(/\s+/g, ' ')
    .trim();

  // Extract window in minutes if present ("in the 45 minutes before...", "in the last 30 minutes", "over 10 minutes")
  const winMatch = /\b(?:in|over|within|during)\s+(?:the\s+)?(?:last\s+|past\s+)?(\d+)\s+minutes?\b/.exec(s);
  const W = winMatch ? Number(winMatch[1]) : null;

  // --- 1. Minutes-since features & beneficiary add recency ---
  if (/\bminutes?\b/.test(s) && /\b(?:since|passed|elapsed|from\s+the\s+latest)\b/.test(s)) {
    if (/\bbeneficiar(?:y|ies)\b|\bsaved\s+(?:this\s+)?payee\b|\badded\s+(?:this\s+)?payee\b/.test(s)) {
      return 'counterparty.mins_since_beneficiary_add';
    }
    if (/\bsim\s+swap|\bsim\s+card\b|\bswapped\b/.test(s)) {
      return 'f.mins_since_sim_swap';
    }
    if (/\bdevice\s+change|\bchanged\s+(?:their\s+)?device|\bmoved\s+the\s+account\b/.test(s)) {
      return 'f.mins_since_device_change';
    }
    if (/\bpassword\s+reset|\breset\s+(?:their\s+)?password\b/.test(s)) {
      return 'f.mins_since_reset';
    }
    if (/\bfail(?:ed)?\b|\bunsuccessful\b|\bsuccess\s+(?:equals|is)\s+false\b|\bdid\s+not\s+(?:work|succeed)\b/.test(s)) {
      return 'f.mins_since_fail';
    }
    if (/\blogin|\blogged\s+in\b/.test(s)) {
      return 'f.mins_since_login';
    }
    if (/\boutgoing\s+payment|\btransfers?,\s*mfs|\bbill\s+payment/.test(s)) {
      return 'f.mins_since_out';
    }
    return '__undefined__.mins_since';
  }

  // --- 2. Windowed History Features (when W !== null) ---
  if (W !== null) {
    // Distinct agents on MFS cash-outs
    if (/\b(?:different|distinct|unique)\b/.test(s) && /\bagents?\b/.test(s)) {
      if (W === 90 && !mentionsExclCurrent) return 'f.agents_90m';
      return `__undefined__.agents_${W}m`;
    }

    // Distinct customers/people on same device (check BEFORE f.devices_60m because phrase mentions "same device")
    if (
      /\b(?:different|distinct|unique)\b/.test(s) &&
      /\b(?:customers?|people|users?)\b/.test(s) &&
      /\bdevice\b/.test(s)
    ) {
      if (W === 60 && !mentionsInclCurrent) return 'f.dev_people_60m';
      return `__undefined__.dev_people_${W}m`;
    }

    // Distinct devices among logins of same customer
    if (/\b(?:different|distinct|unique)\b/.test(s) && /\bdevices?\b/.test(s)) {
      if (W === 60 && !mentionsInclCurrent) return 'f.devices_60m';
      return `__undefined__.devices_${W}m`;
    }

    // Distinct senders / payer accounts to same payee/counterparty
    if (
      (/\b(?:different|distinct|unique)\b/.test(s) &&
        /\b(?:accounts?|senders?|payers?)\b/.test(s) &&
        /\b(?:payee|counterparty|recipient)\b/.test(s)) ||
      /\b(?:senders?|payers?)\s+to\s+(?:the\s+)?same\s+(?:payee|counterparty)\b/.test(s)
    ) {
      if (W === 15 && !mentionsExclCurrent) return 'f.senders_15m';
      if (W === 30 && !mentionsExclCurrent) return 'f.cp_senders_30m';
      if (W === 60) {
        return mentionsInclCurrent ? 'f.senders_to_cp_60m' : 'f.payers_60m';
      }
      return `__undefined__.cp_senders_${W}m`;
    }

    // Failed logins (device vs customer)
    if (
      /\blogins?\b|\blog\s+in\b/.test(s) &&
      /\b(?:fail(?:ed)?|unsuccessful|did\s+not\s+(?:work|succeed)|false)\b/.test(s)
    ) {
      if (/\bsame\s+device\b|\bthis\s+device\b/.test(s)) {
        if (W === 30 && !mentionsInclCurrent) return 'f.dev_fail_30m';
        return `__undefined__.dev_fail_${W}m`;
      }
      if (mentionsInclCurrent) return `__undefined__.failed_logins_${W}m_inc`;
      if (W === 25) return 'f.failed_25m';
      if (W === 20 || W === 30 || W === 45 || W === 60) {
        return `f.failed_logins_${W}m`;
      }
      return `__undefined__.failed_logins_${W}m`;
    }

    // Sum over transfers or logins of same customer (f.cust_amt_60m)
    if (
      /\b(?:sum|total)\b/.test(s) &&
      /\btransfers?\s+or\s+logins?\b|\blogins?\s+or\s+transfers?\b/.test(s)
    ) {
      if (W === 60 && !mentionsInclCurrent) return 'f.cust_amt_60m';
      return `__undefined__.cust_amt_${W}m`;
    }

    // Same-device transfers or MFS cash-outs >= 10000 (f.dev_big_60m)
    if (
      /\bdevice\b/.test(s) &&
      /\b10000\b/.test(s) &&
      (/\btransfers?\b/.test(s) || /\bcash-?outs?\b/.test(s))
    ) {
      if (W === 60 && !mentionsInclCurrent) return 'f.dev_big_60m';
      return `__undefined__.dev_big_${W}m`;
    }

    // Sum over transfers to new payees (first_seen missing or null) (f.out_new_sum_90m)
    if (
      /\b(?:sum|total)\b/.test(s) &&
      /\btransfers?\b/.test(s) &&
      /\b(?:never\s+paid|first\s+paid|first_seen|new\s+payees?|missing\s+or\s+null)\b/.test(s)
    ) {
      if (W === 90 && !mentionsInclCurrent) return 'f.out_new_sum_90m';
      return `__undefined__.out_new_sum_${W}m`;
    }

    // Outgoing payments (all 4 kinds) -> sum or count
    if (
      /\boutgoing\s+payments?\b/.test(s) ||
      (/\btransfers?\b/.test(s) && /\bbill\s+payments?\b/.test(s))
    ) {
      if (/\b(?:sum|total)\b/.test(s)) {
        if (mentionsInclCurrent) {
          return W === 30 ? 'f.out_sum_30m_inc' : `__undefined__.out_sum_${W}m_inc`;
        }
        if (W === 15 || W === 30 || W === 60 || W === 90) {
          return `f.out_sum_${W}m`;
        }
        return `__undefined__.out_sum_${W}m`;
      }
      // Count of outgoing payments
      if (mentionsInclCurrent) return `__undefined__.out_count_${W}m_inc`;
      if (W === 60) return 'f.out_cnt_60m';
      if (W === 10 || W === 15 || W === 20 || W === 25 || W === 30) {
        return `f.out_count_${W}m`;
      }
      return `__undefined__.out_count_${W}m`;
    }

    // Card payments (small_card_10m, card_max_120m, card_max_30m, card counts)
    if (/\bcard\s+(?:payments?|transactions?)\b/.test(s)) {
      if (/\b(?:largest|maximum|highest|max|biggest)\b/.test(s)) {
        if (W === 120 && !mentionsExclCurrent) return 'f.card_max_120m';
        if (W === 30 && !mentionsInclCurrent) return 'f.card_max_30m';
        return `__undefined__.card_max_${W}m`;
      }
      if (/\b100\b/.test(s) && /\b(?:at\s+most|or\s+less|no\s+more\s+than|small)\b/.test(s)) {
        if (W === 10 && !mentionsInclCurrent) return 'f.small_card_10m';
        return `__undefined__.small_card_${W}m`;
      }
      if (mentionsInclCurrent) return `__undefined__.card_count_${W}m_inc`;
      if (W === 5) return 'f.card_cnt_5m';
      if (W === 10) return 'f.card_count_10m';
      if (W === 15) return 'f.card_txn_15m';
      if (W === 30) return 'f.card_30m';
      return `__undefined__.card_count_${W}m`;
    }

    // MFS cash-outs (cash_max_45m, cash_count_60m, cashouts_10m)
    if (/\bmfs\s+cash-?outs?\b|\bcash-?outs?\b/.test(s)) {
      if (/\b(?:largest|maximum|highest|max|biggest)\b/.test(s)) {
        if (W === 45 && !mentionsInclCurrent) return 'f.cash_max_45m';
        return `__undefined__.cash_max_${W}m`;
      }
      if (!mentionsInclCurrent) {
        if (W === 60 && !/\bsame\s+account\b/.test(s)) return 'f.cash_count_60m';
        if (W === 10 && !/\bsame\s+customer\b/.test(s)) return 'f.cashouts_10m';
      }
      return `__undefined__.cashouts_${W}m`;
    }

    // Bill payments (f.bills_20m)
    if (/\bbill\s+payments?\b/.test(s)) {
      if (W === 20 && !mentionsInclCurrent) return 'f.bills_20m';
      return `__undefined__.bills_${W}m`;
    }

    // Largest transfer amount in 60m (f.tr_max_60m)
    if (/\btransfers?\b/.test(s) && /\b(?:largest|maximum|highest|max|biggest)\b/.test(s)) {
      if (W === 60 && !mentionsInclCurrent) return 'f.tr_max_60m';
      return `__undefined__.tr_max_${W}m`;
    }

    return `__undefined__.window_${W}m`;
  }

  // --- 3. Latest-earlier non-windowed history features ---
  if (/\b(?:latest|last|previous|most\s+recent(?:ly)?)\b/.test(s) || /\bearlier\b/.test(s)) {
    if (/\bmemo\b|\bfree\s+text\b/.test(s)) {
      if (/\bcash-?outs?\b|\boutgoing\b/.test(s)) {
        return 'f.last_out_memo';
      }
      if (/\btransfers?\b/.test(s)) {
        return 'f.last_memo';
      }
    }
    if (/\breset\b/.test(s) && /\b(?:method|how)\b/.test(s)) {
      return 'f.last_reset_method';
    }
    if (
      (/\bdevice\s+changes?\b/.test(s) && /\b(?:new\s+device|device\s+after)\b/.test(s)) ||
      (/\bdevice\b/.test(s) && /\bchanged\s+to\b/.test(s))
    ) {
      return 'f.new_device';
    }
  }

  // --- 4. Built-in facts (8 keywords) ---
  if (
    /\bavailable\s+balance\b|\bcould\s+still\s+spend\b|\baccount(?:'s)?\s+balance\b|\bbalance\s+(?:of|in|before)\b|^the\s+balance$/.test(
      s
    )
  ) {
    return 'account.balance';
  }
  if (/\bhour\b/.test(s) && /\b(?:dhaka|clock|when|happened|0\s*[-–to]+\s*23|time)\b/.test(s)) {
    return 'txn.hour';
  }
  if (
    /\b(?:usual\s+city|home\s+(?:geo|city|district|place))\b/.test(s) &&
    /\b(?:whether|where|made|place|location|geo\s+is|event(?:'s)?\s+geo|matches|same\s+as|equals)\b/.test(s)
  ) {
    return 'txn.geo_is_home';
  }
  if (
    /\b(?:percentage|percent|pct|ratio|share)\b/.test(s) &&
    /\b(?:average\s+monthly|monthly\s+(?:average|outgoing))\b/.test(s)
  ) {
    return 'txn.amount_pct_of_monthly_avg';
  }
  if (
    /\bdays?\s+ago\b[\s\S]*\bfirst\s+paid\b|\bhow\s+many\s+days\b[\s\S]*\bfirst\s+paid\b|\bdays?\b[\s\S]*\bsince\b[\s\S]*\bfirst\s+paid\b/.test(
      s
    )
  ) {
    return 'counterparty.first_seen_days';
  }
  if (
    /\bconfirmed\b[\s\S]*\bfraud(?:ster)?\b|\bfraudster\b[\s\S]*\banalysts?\b/.test(s)
  ) {
    return 'counterparty.confirmed_fraud';
  }
  if (
    /\bnever\s+paid\b|\bpayee\s+is\s+new\b|\bnew\s+payee\b|\bwhether\s+(?:the\s+)?payee\s+is\s+new\b/.test(
      s
    )
  ) {
    return 'counterparty.is_new';
  }

  // --- 5. Official `event.*` fields (36 keywords) ---
  // Customer nested fields
  if (/\bsegment\b/.test(s)) return 'event.customer.segment';
  if (/\bage\s+band\b|\bage\s+group\b/.test(s)) return 'event.customer.age_band';
  if (/\baccount\s+was\s+opened\b|\baccount\s+age\b/.test(s)) {
    return 'event.customer.account_age_days';
  }
  if (/\blast\s+active\b|\blast\s+activity\b/.test(s)) {
    return 'event.customer.last_active_days';
  }
  if (/\baverage\s+monthly\s+outgoing\b|\bmonthly\s+average\s+outgoing\b/.test(s)) {
    return 'event.customer.avg_monthly_out';
  }
  if (/\busual\s+city\b|\bhome\s+(?:city|district|geo)\b/.test(s)) {
    return 'event.customer.home_geo';
  }

  // Counterparty nested fields
  if (/\bdate\b[\s\S]*\bfirst\s+paid\b|\bfirst\s+seen\s+date\b/.test(s)) {
    return 'event.counterparty.first_seen';
  }
  if (/\b(?:saved\s+payee|beneficiary)(?:'s)?\s+account\b|\baccount\s+saved\s+as\s+a\s+payee\b|\baccount\s+added\s+as\s+a\s+beneficiary\b/.test(s)) {
    return 'event.beneficiary.account_id';
  }
  if (/\b(?:saved\s+payee|beneficiary)(?:'s)?\s+bank\b/.test(s)) {
    return 'event.beneficiary.bank';
  }
  if (/\b(?:saved\s+payee|beneficiary)(?:'s)?\s+name\b/.test(s)) {
    return 'event.beneficiary.name';
  }
  if (/\b(?:payee|counterparty|recipient)(?:'s)?\s+account\b/.test(s)) {
    return 'event.counterparty.account_id';
  }
  if (/\b(?:payee|counterparty|recipient)(?:'s)?\s+bank\b/.test(s)) {
    return 'event.counterparty.bank';
  }
  if (/\b(?:payee|counterparty|recipient)(?:'s)?\s+name\b/.test(s)) {
    return 'event.counterparty.name';
  }

  // Merchant & card fields
  if (/\bmerchant(?:'s)?\s+category\b|\bwhat\s+the\s+merchant\s+sells\b/.test(s)) {
    return 'event.merchant.category';
  }
  if (/\bmerchant(?:'s)?\s+country\b/.test(s)) {
    return 'event.merchant.country';
  }
  if (/\bmerchant(?:'s)?\s+id\b|^(?:the\s+)?merchant$/.test(s)) {
    return 'event.merchant.id';
  }
  if (/\bhow\s+the\s+card\s+was\s+used\b|\bentry\s+mode\b/.test(s)) {
    return 'event.entry_mode';
  }
  if (/\bcard\s+used\b|\bcard(?:'s)?\s+id\b|^(?:the\s+)?card$/.test(s)) {
    return 'event.card_id';
  }

  // Other event fields
  if (/\bkind\s+of\s+bill\b|\bbiller\s+category\b/.test(s)) {
    return 'event.biller_category';
  }
  if (/\bwhere\s+the\s+remittance\s+came\s+from\b|\bsource\s+country\b|\bremittance\s+country\b/.test(s)) {
    return 'event.source_country';
  }
  if (/\bwho\s+paid\s+the\s+salary\b|\bsalary\s+source\b|^(?:the\s+)?source$/.test(s)) {
    return 'event.source';
  }
  if (/\bmfs\s+agent\b|\bagent\s+who\s+paid\b|\bagent(?:'s)?\s+id\b|^(?:the\s+)?agent$/.test(s)) {
    return 'event.agent_id';
  }
  if (/\bdevice\s+before\s+the\s+change\b|\bold\s+device\b/.test(s)) {
    return 'event.old_device_id';
  }
  if (/\bdevice\s+after\s+the\s+change\b|\bnew\s+device\b/.test(s)) {
    return 'event.new_device_id';
  }
  if (/\bdevice\s+used\b|\bdevice(?:'s)?\s+id\b|^(?:the\s+)?device$/.test(s)) {
    return 'event.device_id';
  }
  if (/\bhow\s+the\s+password\s+was\s+reset\b|\breset\s+method\b|^(?:the\s+)?method$/.test(s)) {
    return 'event.method';
  }
  if (/\bwhether\s+the\s+login\s+(?:worked|succeeded)\b|\blogin\s+success\b/.test(s)) {
    return 'event.success';
  }
  if (/\bseq\s+of\s+the\s+earlier\s+event\b|\breferenced\s+seq\b/.test(s)) {
    return 'event.ref_seq';
  }
  if (/\banalyst(?:s')?\s+verdict\b|^(?:the\s+)?verdict$/.test(s)) {
    return 'event.verdict';
  }
  if (/\btransfer\s+rail\b|^(?:the\s+)?rail$/.test(s)) {
    return 'event.rail';
  }
  if (/\bmemo\b|\bfree\s+text\b/.test(s)) {
    return 'event.memo';
  }
  if (/\bwhere\s+this\s+(?:event|transfer|cash-?out|login)\s+was\s+made\b|\bplace\s+where\b|^(?:the\s+)?(?:place|location|city\s+or\s+district|geo)$/.test(s)) {
    return 'event.geo';
  }
  if (/\bcustomer(?:'s)?\s+(?:own\s+)?account\b|\bsource\s+account\b|^(?:the\s+)?account$/.test(s)) {
    return 'event.account_id';
  }
  if (/\bcustomer(?:'s)?\s+id\b|^(?:the\s+)?customer$/.test(s)) {
    return 'event.customer.id';
  }
  if (/\bevent\s+type\b|\btype\s+of\s+(?:this\s+)?event\b/.test(s)) {
    return 'event.type';
  }
  if (/\bamount\b/.test(s)) {
    return 'event.amount';
  }

  // --- 6. Intentional undefined feature bait (Trap #2: risk score, trust score, etc.) ---
  if (/\b(?:score|rating|tier|index|probability|velocity|limit|average|count|sum|number\s+of)\b/.test(s)) {
    return '__undefined__.unlisted_metric';
  }

  return null;
}

/**
 * Extracts a numeric threshold + comparison operator from a phrase like:
 * - "60 minutes ago or less" / "at least 2" / "2 or more times" / "more than 50000" / "no more than 100" / "less than 5" / "exactly 3"
 */
function parseNumericBoundPhrase(phrase) {
  const s = unprotectInternalPhrases(phrase).trim();
  let m;

  if ((m = /\b(?:at\s+least)\s+(-?\d+)\b/i.exec(s))) {
    return { op: 'gte', value: Number(m[1]) };
  }
  if ((m = /\b(-?\d+)\s+(?:[a-z]+\s+){0,2}or\s+more\b/i.exec(s))) {
    return { op: 'gte', value: Number(m[1]) };
  }
  if ((m = /\b(?:no\s+more\s+than|at\s+most)\s+(-?\d+)\b/i.exec(s))) {
    return { op: 'lte', value: Number(m[1]) };
  }
  if ((m = /\b(-?\d+)\s+(?:[a-z]+\s+){0,2}or\s+less\b/i.exec(s))) {
    return { op: 'lte', value: Number(m[1]) };
  }
  if ((m = /\b(?:more\s+than|greater\s+than)\s+(-?\d+)\b/i.exec(s))) {
    return { op: 'gt', value: Number(m[1]) };
  }
  if ((m = /\b(?:less\s+than|fewer\s+than)\s+(-?\d+)\b/i.exec(s))) {
    return { op: 'lt', value: Number(m[1]) };
  }
  if ((m = /\b(?:is\s+not\s+equal\s+to|is\s+something\s+other\s+than)\s+(-?\d+)\b/i.exec(s))) {
    return { op: 'neq', value: Number(m[1]) };
  }
  if ((m = /\b(?:exactly|equal\s+to|equals)\s+(-?\d+)\b/i.exec(s))) {
    return { op: 'eq', value: Number(m[1]) };
  }
  if ((m = /^(-?\d+)\b/.exec(s))) {
    return { op: 'eq', value: Number(m[1]) };
  }
  return null;
}

/**
 * Parses a single leaf condition clause into `{ fact, op, value }`, or returns null if not a valid leaf.
 */
function parseLeafCondition(rawClause, strings) {
  const clause = unprotectInternalPhrases(cleanClausePrefix(rawClause))
    .replace(/[.;]+$/, '')
    .trim();
  if (!clause) return null;

  // Reject clauses that still visibly start with nested group headers
  if (
    /^(?:it\s+is\s+not\s+the\s+case\s+that|either\b|both\b|all\s+of\b|any\s+(?:one\s+)?of\b|(?:two|three|four|five|\d+)\s+things\b)/i.test(
      clause
    )
  ) {
    return null;
  }

  // --- A. Natural English verb-based idioms ---

  // A1. Recency / "X minutes ago or less" idioms:
  // e.g. "the customer's SIM was swapped 60 minutes ago or less"
  // e.g. "the customer's latest SIM swap was 60 minutes ago or less"
  // e.g. "this customer added this payee as a beneficiary 15 minutes ago or less"
  if (/\bminutes?\s+ago\b/i.test(clause)) {
    const bound = parseNumericBoundPhrase(clause);
    if (bound) {
      let fact = null;
      if (/\bbeneficiar(?:y|ies)\b|\bsaved\s+(?:this\s+)?payee\b|\badded\s+(?:this\s+)?payee\b/i.test(clause)) {
        fact = 'counterparty.mins_since_beneficiary_add';
      } else if (/\bsim\b/i.test(clause)) {
        fact = 'f.mins_since_sim_swap';
      } else if (/\bdevice\s+change|\bchanged\s+(?:their\s+)?device|\bmoved\s+the\s+account\b/i.test(clause)) {
        fact = 'f.mins_since_device_change';
      } else if (/\bpassword\b|\breset\b/i.test(clause)) {
        fact = 'f.mins_since_reset';
      } else if (/\bfail(?:ed)?\b|\bunsuccessful\b/i.test(clause)) {
        fact = 'f.mins_since_fail';
      } else if (/\blogin|\blogged\s+in\b/i.test(clause)) {
        fact = 'f.mins_since_login';
      } else if (/\boutgoing\s+payment|\btransfers?,\s*mfs/i.test(clause)) {
        fact = 'f.mins_since_out';
      }
      if (fact) {
        return { fact, op: bound.op, value: bound.value };
      }
    }
  }

  // A2. Verb-based failed login count in window:
  // e.g. "the customer has failed to log in 2 or more times in the 45 minutes before this event"
  if (
    /\b(?:failed\s+to\s+log\s+in|had\s+[\s\S]*failed\s+logins?)\b/i.test(clause) &&
    /\bin\s+the\s+(\d+)\s+minutes?\b/i.test(clause) &&
    !/^(?:the\s+)?number\s+of\b/i.test(clause)
  ) {
    const bound = parseNumericBoundPhrase(clause);
    const fact = resolveSubjectKeyword(`number of failed logins ${clause}`);
    if (bound && fact) {
      return { fact, op: bound.op, value: bound.value };
    }
  }

  // A3. Verb-based outgoing payment / card payment / MFS cash-out / bill payment count in window:
  // e.g. "the account has already sent 1 or more outgoing payments (...) in the 10 minutes before this one"
  // e.g. "this account already made at least 1 outgoing payment (...) in the 10 minutes before this one"
  if (
    /\b(?:sent|made|had|performed|completed)\b/i.test(clause) &&
    /\bin\s+the\s+(\d+)\s+minutes?\b/i.test(clause) &&
    !/^(?:the\s+)?(?:number|sum|total|largest)\b/i.test(clause)
  ) {
    const bound = parseNumericBoundPhrase(clause);
    const fact = resolveSubjectKeyword(`number of ${clause}`);
    if (bound && fact) {
      return { fact, op: bound.op, value: bound.value };
    }
  }

  // --- B. Standard "<SUBJECT> <OPERATOR_PHRASE> <VALUE>" ---

  // B1. `<SUBJECT> is missing or null`
  let m = /^([\s\S]+?)\s+(?:is|was|are)\s+missing(?:\s+or\s+null)?$/i.exec(clause);
  if (m) {
    const fact = resolveSubjectKeyword(m[1]);
    if (fact) {
      return { fact, op: 'is_missing', value: null };
    }
  }

  // B2. `<SUBJECT> contains any of (these), ignoring case: <LIST>`
  m =
    /^([\s\S]+?)\s+contains(?:\s*,?\s*ignoring\s+case\s*,?)?\s+any\s+of(?:\s+these|\s+the\s+following)?(?:\s*,?\s*ignoring\s+case)?\s*:?\s*([\s\S]+)$/i.exec(
      clause
    );
  if (m) {
    const fact = resolveSubjectKeyword(m[1]);
    if (fact) {
      const listRes = parseValueList(m[2], fact, strings, true);
      if (listRes.ok) {
        return { fact, op: 'contains_any', value: listRes.value };
      }
    }
  }

  // B3. `<SUBJECT> is one of <LIST>` / `<SUBJECT> is none of <LIST>`
  m = /^([\s\S]+?)\s+(?:is|was)\s+(one|none)\s+of(?:\s+these|\s+the\s+following)?\s*:?\s*([\s\S]+)$/i.exec(
    clause
  );
  if (m) {
    const fact = resolveSubjectKeyword(m[1]);
    if (fact) {
      const op = m[2].toLowerCase() === 'one' ? 'in' : 'not_in';
      const listRes = parseValueList(m[3], fact, strings, false);
      if (listRes.ok) {
        return { fact, op, value: listRes.value };
      }
    }
  }

  // B4. `<SUBJECT> is not equal to / is something other than / does not equal <VAL>`
  m =
    /^([\s\S]+?)\s+(?:is\s+not\s+equal\s+to|was\s+not\s+equal\s+to|does\s+not\s+equal|is\s+something\s+other\s+than|was\s+something\s+other\s+than)\s+([\s\S]+)$/i.exec(
      clause
    );
  if (m) {
    const fact = resolveSubjectKeyword(m[1]);
    if (fact) {
      const valRes = parseScalarValue(m[2], fact, strings);
      if (valRes.ok) {
        return { fact, op: 'neq', value: valRes.value };
      }
    }
  }

  // B5. Numeric boundary operators (`gte`, `lte`, `gt`, `lt`)
  // Watch out for "aged 60 or more" -> enum "60+" on event.customer.age_band!
  if (!/,/.test(clause) && /\baged\s+60\s+or\s+more\b/i.test(clause) && !/\bnot\s+equal\b/i.test(clause)) {
    return { fact: 'event.customer.age_band', op: 'eq', value: '60+' };
  }

  const boundaryPatterns = [
    // gte: "is at least X", "is X or more"
    [
      'gte',
      /^([\s\S]+?)\s+(?:is|was|equals)?\s*at\s+least\s+(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?))?$/i,
    ],
    [
      'gte',
      /^([\s\S]+?)\s+(?:is|was)\s+(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?))?\s+or\s+more$/i,
    ],
    // lte: "is no more than X", "is at most X", "is X or less"
    [
      'lte',
      /^([\s\S]+?)\s+(?:is|was|equals)?\s*(?:no\s+more\s+than|at\s+most)\s+(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?))?$/i,
    ],
    [
      'lte',
      /^([\s\S]+?)\s+(?:is|was)\s+(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?))?\s+or\s+less$/i,
    ],
    // gt: "is more than X", "exceeds X"
    [
      'gt',
      /^([\s\S]+?)\s+(?:(?:is|was)\s+(?:more|greater)\s+than|exceeds)\s+(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?))?$/i,
    ],
    // lt: "is less than X", "is fewer than X"
    [
      'lt',
      /^([\s\S]+?)\s+(?:is|was)\s+(?:less|fewer)\s+than\s+(-?\d+)(?:\s*(?:%|percent|taka|minutes?|days?|times?))?$/i,
    ],
  ];

  for (const [op, re] of boundaryPatterns) {
    m = re.exec(clause);
    if (m) {
      const fact = resolveSubjectKeyword(m[1]);
      if (fact) {
        return { fact, op, value: Number(m[2]) };
      }
    }
  }

  // B6a. Explicit equality (`equals`, `is equal to`, `is exactly`) BEFORE natural boolean/enum idioms
  m = /^([\s\S]+?)\s+(?:is\s+equal\s+to|was\s+equal\s+to|equals|is\s+exactly)\s+([\s\S]+)$/i.exec(
    clause
  );
  if (m) {
    const fact = resolveSubjectKeyword(m[1]);
    if (fact) {
      const valRes = parseScalarValue(m[2], fact, strings);
      if (valRes.ok) {
        return { fact, op: 'eq', value: valRes.value };
      }
    }
  }

  // --- C. Standalone Natural Boolean & Enum Idioms (single clause, no unconsumed commas) ---
  if (!/,/.test(clause)) {
    // C1. Payee is new (`counterparty.is_new`)
    if (
      /\btransfer\s+to\s+a\s+payee\b[\s\S]*\bnever\s+paid\s+before\b/i.test(clause) ||
      /\b(?:this\s+customer|the\s+customer|they)\s+(?:has|have)\s+never\s+paid\s+this\s+payee(?:\s+before)?\b/i.test(
        clause
      ) ||
      /^(?:whether\s+)?(?:the\s+|this\s+)?payee\s+is\s+new$/i.test(clause)
    ) {
      return { fact: 'counterparty.is_new', op: 'eq', value: true };
    }
    if (
      /\b(?:this\s+customer|the\s+customer|they)\s+(?:has|have)\s+(?:already\s+)?paid\s+this\s+payee\s+before\b/i.test(
        clause
      )
    ) {
      return { fact: 'counterparty.is_new', op: 'eq', value: false };
    }

    // C2. Confirmed fraudster (`counterparty.confirmed_fraud`)
    if (
      /\banalysts?\s+have\s+not\s+confirmed\s+(?:this|the)\s+payee\s+as\s+a\s+fraudster\b/i.test(clause) ||
      /\b(?:this|the)\s+payee\s+has\s+not\s+been\s+confirmed\s+as\s+a\s+fraudster\b/i.test(clause) ||
      /\b(?:this|the)\s+payee\s+is\s+not\s+(?:a\s+)?confirmed\s+fraudster\b/i.test(clause)
    ) {
      return { fact: 'counterparty.confirmed_fraud', op: 'eq', value: false };
    }
    if (
      /\banalysts?\s+have\s+confirmed\s+(?:this|the)\s+payee\s+as\s+a\s+fraudster\b/i.test(clause) ||
      /\b(?:this|the)\s+payee\s+has\s+been\s+confirmed\s+as\s+a\s+fraudster\b/i.test(clause) ||
      /\b(?:this|the)\s+payee\s+is\s+(?:a\s+)?confirmed\s+fraudster\b/i.test(clause)
    ) {
      return { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true };
    }

    // C3. Geo is home (`txn.geo_is_home`)
    if (
      /\b(?:made|happened|done)\s+(?:in|from|at)\s+(?:the\s+customer's|their)\s+(?:usual\s+city(?:\s+or\s+district)?|home\s+(?:city|district|geo))\b/i.test(
        clause
      )
    ) {
      return { fact: 'txn.geo_is_home', op: 'eq', value: true };
    }
    if (
      /\b(?:made|happened|done)\s+(?:outside|away\s+from)\s+(?:the\s+customer's|their)\s+(?:usual\s+city(?:\s+or\s+district)?|home\s+(?:city|district|geo))\b/i.test(
        clause
      ) ||
      /\bwhere\s+this\s+event\s+was\s+made\s+is\s+not\s+(?:the\s+customer's|their)\s+(?:usual\s+city(?:\s+or\s+district)?|home\s+geo)\b/i.test(
        clause
      )
    ) {
      return { fact: 'txn.geo_is_home', op: 'eq', value: false };
    }

    // C4. Login worked / failed (`event.success`)
    if (/^(?:the\s+)?login\s+(?:worked|succeeded)$/i.test(clause)) {
      return { fact: 'event.success', op: 'eq', value: true };
    }
    if (/^(?:the\s+)?login\s+(?:failed|did\s+not\s+(?:work|succeed))$/i.test(clause)) {
      return { fact: 'event.success', op: 'eq', value: false };
    }

    // C5. Rail plain-word idioms ("sent by RTGS", "sent over NPSB", "an internal transfer")
    m = /\b(?:sent|transferred|made)\s+(?:by|over|via|through)\s+(NPSB|BEFTN|RTGS|INTERNAL)\b/i.exec(
      clause
    );
    if (m) {
      return { fact: 'event.rail', op: 'eq', value: m[1].toUpperCase() };
    }
    if (/^(?:it\s+is|it's|this\s+is)\s+an\s+internal\s+transfer$/i.test(clause)) {
      return { fact: 'event.rail', op: 'eq', value: 'INTERNAL' };
    }

    // C6. Segment / age band / entry_mode plain-word idioms
    if (/\bcard\s+was\s+used\s+online\b/i.test(clause)) {
      return { fact: 'event.entry_mode', op: 'eq', value: 'ONLINE' };
    }
    if (/\bcard\s+was\s+used\s+at\s+a\s+point\s+of\s+sale\b/i.test(clause)) {
      return { fact: 'event.entry_mode', op: 'eq', value: 'POS' };
    }
    if (/\bcustomer\b/i.test(clause) && !/\bnot\b/i.test(clause) && !/\bsegment\b|\bage\s+band\b/i.test(clause)) {
      for (const [seg, re] of ENUM_LOOKUP['event.customer.segment']) {
        if (re.test(clause) && /^(?:the\s+|this\s+)?customer\s+is\b|^for\s+/i.test(clause)) {
          return { fact: 'event.customer.segment', op: 'eq', value: seg };
        }
      }
      for (const [band, re] of ENUM_LOOKUP['event.customer.age_band']) {
        if (re.test(clause) && /\bcustomer\s+is\b/i.test(clause)) {
          return { fact: 'event.customer.age_band', op: 'eq', value: band };
        }
      }
    }

    // C7. Event type plain-word idioms ("it's a transfer", "this event is an MFS cash-out")
    m = /^(?:it\s+is|it's|this\s+(?:event\s+)?is)\s+([\s\S]+)$/i.exec(clause);
    if (m) {
      for (const [evType, re] of ENUM_LOOKUP['event.type']) {
        if (re.test(m[1].trim())) {
          return { fact: 'event.type', op: 'eq', value: evType };
        }
      }
    }

    // C7b. Customer last active N days ago or more / or less -> event.customer.last_active_days
    m = /^(?:the\s+|this\s+)?customer\s+was\s+last\s+active\s+(?:at\s+(least|most)\s+(\d+)\s+days?\s+ago|(\d+)\s+days?\s+ago\s+or\s+(more|less)|more\s+than\s+(\d+)\s+days?\s+ago|(?:less|fewer)\s+than\s+(\d+)\s+days?\s+ago)$/i.exec(
      clause
    );
    if (m) {
      if (m[1] && m[2]) {
        return {
          fact: 'event.customer.last_active_days',
          op: m[1].toLowerCase() === 'least' ? 'gte' : 'lte',
          value: Number(m[2]),
        };
      }
      if (m[3] && m[4]) {
        return {
          fact: 'event.customer.last_active_days',
          op: m[4].toLowerCase() === 'more' ? 'gte' : 'lte',
          value: Number(m[3]),
        };
      }
      if (m[5]) {
        return { fact: 'event.customer.last_active_days', op: 'gt', value: Number(m[5]) };
      }
      if (m[6]) {
        return { fact: 'event.customer.last_active_days', op: 'lt', value: Number(m[6]) };
      }
    }

    // C8. Beneficiary never added -> is_missing
    if (/\bnever\s+(?:added|saved)\s+this\s+payee\s+as\s+a\s+beneficiary\b/i.test(clause)) {
      return { fact: 'counterparty.mins_since_beneficiary_add', op: 'is_missing', value: null };
    }
  }

  // B6b. Generic `<SUBJECT> is/was <VAL>` fallback
  m = /^([\s\S]+?)\s+(?:is|was)\s+([\s\S]+)$/i.exec(clause);
  if (m) {
    const fact = resolveSubjectKeyword(m[1]);
    if (fact) {
      const valRes = parseScalarValue(m[2], fact, strings);
      if (valRes.ok) {
        return { fact, op: 'eq', value: valRes.value };
      }
    }
  }

  return null;
}

/**
 * Recursive-descent parser for protected condition expressions (supports arbitrary nesting of
 * `all`, `any`, `not`, empty `all`/`any`, `both ... and ...`, `either ... or ...`, spoken lists).
 */
function parseProtectedCondition(rawStr, strings, memo = new Map()) {
  const s = cleanClausePrefix(rawStr);
  if (!s) return null;
  if (memo.has(s)) return memo.get(s);

  const parseRec = (sub) => parseProtectedCondition(sub, strings, memo);

  // 1. Empty `all` / empty `any` (§1.7: "all of an empty list of conditions are met, which is always true")
  if (
    /^(?:all|every\s+one)\s+of\s+an\s+empty\s+list\s+of\s+conditions\b/i.test(s)
  ) {
    const res = { all: [] };
    memo.set(s, res);
    return res;
  }
  if (
    /^(?:any(?:\s+one)?|at\s+least\s+one)\s+of\s+an\s+empty\s+list\s+of\s+conditions\b/i.test(
      s
    )
  ) {
    const res = { any: [] };
    memo.set(s, res);
    return res;
  }

  // 2. Spoken-list headers introducing `all` or `any` with `:`
  // e.g. "all of these: ...", "three things come together: ...", "any one of these: ..."
  const allHeaderRe =
    /^(?:all\s+(?:(\d+|two|three|four|five|six|seven|eight)\s+)?of\s+(?:these|the\s+following)(?:\s+conditions|\s+things)?(?:\s+are\s+(?:met|true)|\s+hold|\s+come\s+together)?|both\s+of\s+(?:these|the\s+following)(?:\s+conditions|\s+things)?(?:\s+are\s+(?:met|true)|\s+hold)?|(\d+|two|three|four|five|six|seven|eight)\s+(?:things|conditions)(?:\s+come\s+together|\s+are\s+(?:met|true)|\s+hold|\s+happen)?)\s*:\s*([\s\S]+)$/i;
  let m = allHeaderRe.exec(s);
  if (m) {
    const countToken = (m[1] || m[2] || '').toLowerCase();
    const expected = countToken
      ? WORD_NUMBERS[countToken] || Number(countToken) || null
      : /^both\s+of\b/i.test(s)
        ? 2
        : null;
    const body = m[3];
    const children =
      (body.includes(';')
        ? trySplitIntoConditions(body, /\s*;\s*(?:and\s+)?/, parseRec, expected)
        : null) ||
      trySplitIntoConditions(
        body,
        /\s*(?:[,;]\s*and\s+|[,;]\s+|\s+and\s+)\s*/,
        parseRec,
        expected
      ) ||
      (expected === null
        ? trySplitIntoConditions(
            body,
            /\s*(?:[,;]\s*and\s+|[,;]\s+|\s+and\s+)\s*/,
            parseRec
          )
        : null);
    if (children) {
      const res = { all: children };
      memo.set(s, res);
      return res;
    }
    if (expected === null || expected === 1) {
      const single = parseRec(body);
      if (single) {
        const res = { all: [single] };
        memo.set(s, res);
        return res;
      }
    }
  }

  const anyHeaderRe =
    /^(?:any(?:\s+one)?\s+of\s+(?:these|the\s+following)?\s*(?:(\d+|two|three|four|five|six|seven|eight)\s+)?(?:conditions|things)?(?:\s+is\s+(?:met|true)|\s+holds)?|at\s+least\s+one\s+of\s+(?:these|the\s+following)\s*(?:(\d+|two|three|four|five|six|seven|eight)\s+)?(?:conditions|things)?(?:\s+is\s+(?:met|true)|\s+holds)?|either\s+of\s+(?:these|the\s+following)(?:\s+two)?(?:\s+conditions|\s+things)?)\s*:\s*([\s\S]+)$/i;
  m = anyHeaderRe.exec(s);
  if (m) {
    const countToken = (m[1] || m[2] || '').toLowerCase();
    const expected = countToken
      ? WORD_NUMBERS[countToken] || Number(countToken) || null
      : /^either\s+of\b/i.test(s)
        ? 2
        : null;
    const body = m[3];
    const children =
      (body.includes(';')
        ? trySplitIntoConditions(body, /\s*;\s*(?:or\s+)?/, parseRec, expected)
        : null) ||
      trySplitIntoConditions(
        body,
        /\s*(?:[,;]\s*or\s+|[,;]\s+|\s+or\s+)\s*/,
        parseRec,
        expected
      ) ||
      (expected === null
        ? trySplitIntoConditions(
            body,
            /\s*(?:[,;]\s*or\s+|[,;]\s+|\s+or\s+)\s*/,
            parseRec
          )
        : null);
    if (children) {
      const res = { any: children };
      memo.set(s, res);
      return res;
    }
    if (expected === null || expected === 1) {
      const single = parseRec(body);
      if (single) {
        const res = { any: [single] };
        memo.set(s, res);
        return res;
      }
    }
  }

  // 3. Ungrouped top-level conjunction/disjunction BEFORE stripping leading `both` / `either` / `not`:
  //    Because incomplete prefixes like "both A", "either A", or "it is not the case that both A"
  //    fail validation, trying unstripped splits first automatically resolves scope for:
  //    - "either A or B, and C" -> all(any(A, B), C)
  //    - "both A and B, or C" -> any(all(A, B), C)
  //    - "it is not the case that A, and B" -> all(not(A), B)
  //    - "it is not the case that both A and B" -> falls through to step 5 -> not(all(A, B))
  {
    const hasTopAnd = findTopLevelMatches(s, /\band\b/).length > 0;
    const hasTopOr = findTopLevelMatches(s, /\bor\b/).length > 0;

    const hasNestedListHeader =
      /\b(?:all|any(?:\s+one)?|at\s+least\s+one|both|either)\s+(?:(?:\d+|two|three|four|five|six|seven|eight)\s+)?of\s+(?:these|the\s+following)[^:]*:/i.test(
        s
      );

    // Allow Oxford-comma lists "A, B, and C" when `and` is present without `or` or nested list headers
    const andSep =
      hasTopAnd && !hasTopOr && !hasNestedListHeader && !/^both\b/i.test(s)
        ? /\s*(?:[,;]\s*and\s+|[,;]\s+|\s+and\s+)\s*/
        : /\s*(?:[,;]\s*and\s+|\s+and\s+)\s*/;
    const unstrippedAnd = hasTopAnd
      ? trySplitIntoConditions(s, andSep, parseRec)
      : null;
    if (unstrippedAnd) {
      const res = { all: unstrippedAnd };
      memo.set(s, res);
      return res;
    }

    // Symmetrically allow "A, B, or C" when `or` is present without `and` or nested list headers
    const orSep =
      hasTopOr && !hasTopAnd && !hasNestedListHeader && !/^either\b/i.test(s)
        ? /\s*(?:[,;]\s*or\s+|[,;]\s+|\s+or\s+)\s*/
        : /\s*(?:[,;]\s*or\s+|\s+or\s+)\s*/;
    const unstrippedOr = hasTopOr
      ? trySplitIntoConditions(s, orSep, parseRec)
      : null;
    if (unstrippedOr) {
      const res = { any: unstrippedOr };
      memo.set(s, res);
      return res;
    }
  }

  // 4. Explicit `both <A> and <B>` or `either <A> or <B>` wrapping the entire expression
  if (/^both\s+/i.test(s)) {
    const body = s.replace(/^both\s+/i, '');
    const parts =
      trySplitIntoConditions(body, /\s*(?:[,;]\s*and\s+|\s+and\s+)\s*/, parseRec) ||
      trySplitIntoConditions(body, /\s*(?:[,;]\s*and\s+|[,;]\s+|\s+and\s+)\s*/, parseRec);
    if (parts) {
      const res = { all: parts };
      memo.set(s, res);
      return res;
    }
    memo.set(s, null);
    return null;
  }

  if (/^either\s+/i.test(s)) {
    const body = s.replace(/^either\s+/i, '');
    const parts =
      trySplitIntoConditions(body, /\s*(?:[,;]\s*or\s+|\s+or\s+)\s*/, parseRec) ||
      trySplitIntoConditions(body, /\s*(?:[,;]\s*or\s+|[,;]\s+|\s+or\s+)\s*/, parseRec);
    if (parts) {
      const res = { any: parts };
      memo.set(s, res);
      return res;
    }
    memo.set(s, null);
    return null;
  }

  // 5. Prefix `not`: "it is not the case that <child>"
  m = /^it\s+is\s+not\s+the\s+case\s+that\s+([\s\S]+)$/i.exec(s);
  if (m) {
    const inner = parseRec(m[1]);
    if (inner) {
      const res = { not: inner };
      memo.set(s, res);
      return res;
    }
    memo.set(s, null);
    return null;
  }

  // 5. Leaf condition
  const leaf = parseLeafCondition(s, strings);
  memo.set(s, leaf);
  return leaf;
}

/**
 * Compiles a single spoken-English `rule.text` deterministically into `{ when, then, stop }`,
 * or returns `null` if it cannot be compiled.
 */
function parseRuleText(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }

  const maskedRes = maskQuotedStrings(text);
  if (!maskedRes) {
    return null;
  }

  const extracted = extractOutcomeAndCondition(maskedRes.masked);
  if (!extracted) {
    return null;
  }

  const protectedCond = protectInternalPhrases(extracted.condText);
  const when = parseProtectedCondition(protectedCond, maskedRes.strings);
  if (!when) {
    return null;
  }

  return {
    when,
    then: extracted.then,
    stop: extracted.stop,
  };
}

module.exports = {
  maskQuotedStrings,
  extractOutcomeAndCondition,
  resolveSubjectKeyword,
  parseRuleText,
};

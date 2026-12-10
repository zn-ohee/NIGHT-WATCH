'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { SessionStore } = require('../src/session/sessionStore');
const { createFactResolver } = require('../src/engine/facts');
const {
  evaluateCondition,
  evaluateRuleset,
} = require('../src/engine/evaluator');
const night0 = require('./fixtures/night0.json');

const BASE_CUSTOMER = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 400,
  last_active_days: 1,
  avg_monthly_out: 30000,
  home_geo: 'Dhaka',
};

function makeSession() {
  const store = new SessionStore();
  return store.create('S-EVAL', {
    night_start: '2026-12-10T22:00:00+06:00',
    night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 5,
    gap_timeout_ms: 1500,
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 80000 }],
    rules: {
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [],
    },
  });
}

function makeTransfer(overrides = {}) {
  return {
    session_id: 'S-EVAL',
    seq: 2,
    type: 'TRANSFER',
    ts: '2026-12-10T22:30:00+06:00',
    received_at: '2026-12-10T22:30:00+06:00',
    customer: BASE_CUSTOMER,
    account_id: 'A-1',
    amount: 15000,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: {
      account_id: 'X-1',
      bank: 'Eastern Bank',
      name: 'Rakib',
      first_seen: null,
    },
    memo: 'invest bonus',
    ...overrides,
  };
}

describe('Step 4: Deterministic Condition & Rule Engine Evaluator', () => {
  it('evaluates Night 0 (P-03) R-2 compiled ruleset on seq=6 to the exact expected decision, reason_codes, matched_rules, and facts', () => {
    const startEvent = night0.deliveries[0].event;
    const store = new SessionStore();
    const session = store.create(startEvent.session_id, startEvent.config);

    const bySeq = new Map(night0.deliveries.map((d) => [d.event.seq, d.event]));
    for (let s = 1; s <= 5; s++) {
      session.history.push(bySeq.get(s));
    }

    // Exact compiled ruleset of R-2 from Rule Language §1.7 (page 8)
    const compiledR2 = {
      version: 'R-2',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-ATO-02',
          priority: 10,
          enabled: true,
          when: {
            all: [
              { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
              { fact: 'counterparty.is_new', op: 'eq', value: true },
              {
                any: [
                  { fact: 'event.amount', op: 'gte', value: 50000 },
                  { fact: 'f.out_count_10m', op: 'gte', value: 1 },
                ],
              },
            ],
          },
          then: {
            decision: 'DECLINE',
            reason: 'ACCOUNT_TAKEOVER',
            freeze: true,
          },
          stop: true,
        },
        {
          id: 'R-ATO-03',
          priority: 20,
          enabled: true,
          when: {
            all: [
              { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
              { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
            ],
          },
          then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
          stop: false,
        },
      ],
    };

    const seq6 = bySeq.get(6);
    const expectedBody = night0.deliveries.find((d) => d.event.seq === 6).body;
    const result = evaluateRuleset(compiledR2, seq6, session);

    assert.equal(result.decision, expectedBody.decision);
    assert.deepEqual(result.reason_codes, expectedBody.reason_codes);
    assert.deepEqual(result.matched_rules, expectedBody.matched_rules);
    assert.equal(result.shouldFreeze, false);
    assert.deepEqual(result.facts, expectedBody.facts);
    assert.deepEqual(Object.keys(result.facts), Object.keys(expectedBody.facts));
  });

  it('Trap #3: enforces strict JSON types (booleans !== numbers) and returns false on missing/null/type-mismatch even for neq and not_in', () => {
    const session = makeSession();
    const tx = makeTransfer();
    const resolver = createFactResolver(tx, session);

    // Spec §1.4 example: counterparty.is_new is true, compared with number 1 -> false for BOTH eq and neq!
    assert.equal(
      evaluateCondition({ fact: 'counterparty.is_new', op: 'eq', value: 1 }, resolver),
      false
    );
    assert.equal(
      evaluateCondition({ fact: 'counterparty.is_new', op: 'neq', value: 1 }, resolver),
      false
    );
    // Surrounding `not` flips false to true!
    assert.equal(
      evaluateCondition(
        { not: { fact: 'counterparty.is_new', op: 'neq', value: 1 } },
        resolver
      ),
      true
    );

    // Numeric operators on boolean fact -> false
    assert.equal(
      evaluateCondition({ fact: 'counterparty.is_new', op: 'gte', value: 0 }, resolver),
      false
    );

    // Missing fact (merchant.category on TRANSFER, or undefined f.risk_score):
    // EVERY operator except is_missing MUST return false — including neq and not_in (even with empty array [])!
    for (const cond of [
      { fact: 'event.merchant.category', op: 'eq', value: 'GROCERY' },
      { fact: 'event.merchant.category', op: 'neq', value: 'GROCERY' },
      { fact: 'event.merchant.category', op: 'in', value: ['GROCERY'] },
      { fact: 'event.merchant.category', op: 'not_in', value: ['GROCERY'] },
      { fact: 'event.merchant.category', op: 'not_in', value: [] },
      { fact: 'event.merchant.category', op: 'contains_any', value: [''] },
      { fact: 'f.risk_score', op: 'gt', value: 50 },
      { fact: 'f.risk_score', op: 'neq', value: 50 },
    ]) {
      assert.equal(evaluateCondition(cond, resolver), false, `Expected false for ${JSON.stringify(cond)}`);
    }

    // is_missing is true for missing/null, and false for "", 0, false
    assert.equal(
      evaluateCondition({ fact: 'event.merchant.category', op: 'is_missing', value: null }, resolver),
      true
    );
    assert.equal(
      evaluateCondition({ fact: 'f.risk_score', op: 'is_missing', value: true }, resolver),
      true
    );

    const txEmptyMemo = makeTransfer({ memo: '' });
    const resEmptyMemo = createFactResolver(txEmptyMemo, session);
    assert.equal(
      evaluateCondition({ fact: 'event.memo', op: 'is_missing', value: null }, resEmptyMemo),
      false
    );
    assert.equal(
      evaluateCondition({ fact: 'f.out_count_10m', op: 'is_missing', value: null }, resEmptyMemo),
      false
    );
  });

  it('evaluates in, not_in, contains_any (Unicode NFC + lowercase), and empty all/any accurately', () => {
    const session = makeSession();
    // Decomposed NFD e + combining acute (\u0065\u0301) and Bangla decomposed
    const tx = makeTransfer({
      memo: 'Urgent CAFE\u0301 ক্যাশ পেমেন্ট',
    });
    const resolver = createFactResolver(tx, session);

    // Composed NFC lowercase "caf\u00e9" must match decomposed NFD uppercase "CAFE\u0301"
    assert.equal(
      evaluateCondition(
        { fact: 'event.memo', op: 'contains_any', value: ['nope', 'caf\u00e9'] },
        resolver
      ),
      true
    );
    assert.equal(
      evaluateCondition(
        { fact: 'event.memo', op: 'contains_any', value: ['ক্যাশ'] },
        resolver
      ),
      true
    );
    // Empty array on contains_any -> false
    assert.equal(
      evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [] }, resolver),
      false
    );
    // Empty string element "" in contains_any matches any present string
    assert.equal(
      evaluateCondition({ fact: 'event.memo', op: 'contains_any', value: [''] }, resolver),
      true
    );
    // contains_any on numeric fact -> false
    assert.equal(
      evaluateCondition({ fact: 'event.amount', op: 'contains_any', value: ['15000'] }, resolver),
      false
    );

    // in / not_in with empty list and mixed types on present fact
    assert.equal(
      evaluateCondition({ fact: 'event.rail', op: 'in', value: [] }, resolver),
      false
    );
    assert.equal(
      evaluateCondition({ fact: 'event.rail', op: 'not_in', value: [] }, resolver),
      true
    );
    assert.equal(
      evaluateCondition({ fact: 'counterparty.is_new', op: 'not_in', value: [1, 'true'] }, resolver),
      true
    );

    // Empty all -> true; empty any -> false
    assert.equal(evaluateCondition({ all: [] }, resolver), true);
    assert.equal(evaluateCondition({ any: [] }, resolver), false);
  });

  it('sorts by priority ASC & code-point id ASC, skips disabled rules & their facts, escalates DECLINE > HOLD > APPROVE, and honors stop & freeze', () => {
    const session = makeSession();
    const tx = makeTransfer({ amount: 25000 });

    const ruleset = {
      version: 'R-MULTI',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-DISABLED',
          priority: 1,
          enabled: false,
          when: { fact: 'f.card_30m', op: 'is_missing', value: true },
          then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true },
          stop: true,
        },
        {
          id: 'R-B',
          priority: 10,
          enabled: true,
          when: { fact: 'event.amount', op: 'gte', value: 10000 },
          then: { decision: 'HOLD', reason: 'MULE_ACTIVITY' },
          stop: false,
        },
        {
          id: 'R-A', // Same priority 10 as R-B -> R-A must evaluate BEFORE R-B!
          priority: 10,
          enabled: true,
          when: { fact: 'txn.hour', op: 'eq', value: 22 },
          then: { decision: 'APPROVE', reason: 'NONE' },
          stop: false,
        },
        {
          id: 'R-C',
          priority: 20,
          enabled: true,
          when: {
            all: [
              { fact: 'account.balance', op: 'gte', value: 50000 },
              { fact: 'f.undefined_custom', op: 'is_missing', value: true },
            ],
          },
          then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
          stop: true,
        },
        {
          id: 'R-AFTER-STOP',
          priority: 30,
          enabled: true,
          when: { fact: 'f.out_count_10m', op: 'eq', value: 0 },
          then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM' },
          stop: false,
        },
      ],
    };

    const res = evaluateRuleset(ruleset, tx, session);

    // R-DISABLED skipped; R-A, R-B, R-C match in order; R-C has stop: true so R-AFTER-STOP is not evaluated!
    assert.deepEqual(res.matched_rules, ['R-A', 'R-B', 'R-C']);
    assert.equal(res.decision, 'DECLINE');
    // NONE from R-A is omitted because MULE_ACTIVITY and ACCOUNT_TAKEOVER are present, in evaluation order!
    assert.deepEqual(res.reason_codes, ['MULE_ACTIVITY', 'ACCOUNT_TAKEOVER']);
    assert.equal(res.shouldFreeze, true);

    // Facts must include ALL enabled rules' built-in facts & official features (even R-AFTER-STOP!),
    // but NOT disabled rules' facts (f.card_30m), NOT event.* (event.amount), and NOT undefined (f.undefined_custom)!
    assert.deepEqual(res.facts, {
      'txn.hour': 22,
      'account.balance': 80000,
      'f.out_count_10m': 0,
    });
  });
});

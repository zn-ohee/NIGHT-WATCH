'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { FEATURE_KEYWORDS } = require('../src/constants/keywords');
const { SessionStore } = require('../src/session/sessionStore');
const {
  FEATURE_DEFS,
  resolveFact,
  createFactResolver,
} = require('../src/engine/facts');
const night0 = require('./fixtures/night0.json');

const CUST_1 = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 500,
  last_active_days: 2,
  avg_monthly_out: 20000,
  home_geo: 'Dhaka',
};

function createTestSession(accounts = [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }]) {
  const store = new SessionStore();
  return store.create('S-FACTS', {
    night_start: '2026-12-10T22:00:00+06:00',
    night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 5,
    gap_timeout_ms: 1500,
    accounts,
    rules: {
      version: 'R-1',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [],
    },
  });
}

describe('Step 3: Event Fields, 8 Built-in Facts & All 49 History Features', () => {
  it('defines all 49 official FEATURE_KEYWORDS and zero unofficial features', () => {
    const definedNames = Object.keys(FEATURE_DEFS).sort();
    const officialNames = [...FEATURE_KEYWORDS].sort();
    assert.equal(definedNames.length, 49);
    assert.deepEqual(definedNames, officialNames);
  });

  it('matches Night 0 (P-03) delivery seq=6 facts identically after ordering [1,2,3,4,5]', () => {
    const startEvent = night0.deliveries[0].event;
    const store = new SessionStore();
    const session = store.create(startEvent.session_id, startEvent.config);

    // Push seq 1..5 in true seq order (note deliveries[2] is seq=3, deliveries[3] is seq=4)
    const bySeq = new Map(night0.deliveries.map((d) => [d.event.seq, d.event]));
    for (let s = 1; s <= 5; s++) {
      session.history.push(bySeq.get(s));
    }

    const seq6 = bySeq.get(6);
    const expectedFacts = night0.deliveries.find((d) => d.event.seq === 6).body.facts;
    const resolver = createFactResolver(seq6, session);

    const actualFacts = {};
    for (const key of Object.keys(expectedFacts)) {
      actualFacts[key] = resolver.get(key);
    }
    assert.deepEqual(actualFacts, expectedFacts);

    // Also verify all other built-in facts on seq=6
    assert.equal(resolver.get('account.balance'), 80000);
    assert.equal(resolver.get('txn.hour'), 23);
    assert.equal(resolver.get('txn.geo_is_home'), false); // Dhaka !== Rajshahi
    assert.equal(resolver.get('txn.amount_pct_of_monthly_avg'), 50); // floor(15000*100/30000)
    assert.equal(resolver.get('counterparty.first_seen_days'), null);
    assert.equal(resolver.get('counterparty.confirmed_fraud'), false);
    assert.equal(resolver.get('counterparty.mins_since_beneficiary_add'), null);
  });

  it('computes all 8 built-in facts accurately across edge cases (calendar days, >32-bit amounts, avg=0, non-applicable types)', () => {
    const session = createTestSession([
      { account_id: 'A-1', customer_id: 'C-1', balance: 5000000000 },
    ]);
    session.confirmedFraudPayees.add('X-FRAUD');
    session.history.push({
      session_id: 'S-FACTS',
      seq: 2,
      type: 'BENEFICIARY_ADD',
      ts: '2026-12-10T23:50:10+06:00',
      received_at: '2026-12-10T23:50:10+06:00',
      customer: CUST_1,
      beneficiary: { account_id: 'X-FRAUD', bank: 'B', name: 'Bad' },
    });

    // Transfer 15 minutes and 55 seconds later, after midnight in Dhaka (2026-12-11T00:06:05+06:00)
    const transfer = {
      session_id: 'S-FACTS',
      seq: 3,
      type: 'TRANSFER',
      ts: '2026-12-11T00:06:05+06:00',
      received_at: '2026-12-11T00:06:05+06:00',
      customer: { ...CUST_1, avg_monthly_out: 0 },
      account_id: 'A-1',
      amount: 3000000000, // > 32-bit signed int
      rail: 'RTGS',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: 'X-FRAUD',
        bank: 'B',
        name: 'Bad',
        first_seen: '2026-12-10', // 1 calendar day ago in Dhaka even though < 24h!
      },
    };

    assert.equal(resolveFact('account.balance', transfer, session), 5000000000);
    assert.equal(resolveFact('txn.hour', transfer, session), 0);
    assert.equal(resolveFact('txn.geo_is_home', transfer, session), true);
    // floor(3_000_000_000 * 100 / max(1, 0)) = 300_000_000_000
    assert.equal(
      resolveFact('txn.amount_pct_of_monthly_avg', transfer, session),
      300000000000
    );
    assert.equal(resolveFact('counterparty.is_new', transfer, session), false);
    assert.equal(resolveFact('counterparty.first_seen_days', transfer, session), 1);
    assert.equal(resolveFact('counterparty.confirmed_fraud', transfer, session), true);
    // 23:50:10 -> 00:06:05 = 15m 55s -> rounds down to 15 whole minutes
    assert.equal(
      resolveFact('counterparty.mins_since_beneficiary_add', transfer, session),
      15
    );

    // CARD_TXN has no geo and is not a TRANSFER
    const cardTxn = {
      session_id: 'S-FACTS',
      seq: 4,
      type: 'CARD_TXN',
      ts: '2026-12-11T01:00:00+06:00',
      received_at: '2026-12-11T01:00:00+06:00',
      customer: CUST_1,
      account_id: 'A-1',
      amount: 5000,
      card_id: 'CARD-1',
      merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
      entry_mode: 'ONLINE',
    };
    assert.equal(resolveFact('txn.geo_is_home', cardTxn, session), null);
    assert.equal(resolveFact('counterparty.is_new', cardTxn, session), null);
    assert.equal(resolveFact('counterparty.confirmed_fraud', cardTxn, session), null);

    // SALARY_CREDIT is money-in -> money-out built-in facts must be missing (null)
    const salary = {
      session_id: 'S-FACTS',
      seq: 5,
      type: 'SALARY_CREDIT',
      ts: '2026-12-11T02:00:00+06:00',
      received_at: '2026-12-11T02:00:00+06:00',
      customer: CUST_1,
      account_id: 'A-1',
      amount: 50000,
      source: 'Employer',
    };
    assert.equal(resolveFact('account.balance', salary, session), null);
    assert.equal(resolveFact('txn.hour', salary, session), null);
    assert.equal(resolveFact('txn.amount_pct_of_monthly_avg', salary, session), null);
  });

  it('resolves event.* fields strictly from the 36 official keywords (empty string "" is present; extra/unlisted paths are null)', () => {
    const session = createTestSession();
    const mfs = {
      session_id: 'S-FACTS',
      seq: 2,
      type: 'MFS_CASHOUT',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: CUST_1,
      account_id: 'A-1',
      amount: 1000,
      agent_id: 'AG-7',
      geo: 'Dhaka',
      memo: '', // empty string is present!
      undocumented_field: 'secret',
    };

    assert.equal(resolveFact('event.memo', mfs, session), '');
    assert.equal(resolveFact('event.customer.segment', mfs, session), 'SALARIED');
    assert.equal(resolveFact('event.merchant.category', mfs, session), null);
    // Unlisted event paths must evaluate to null
    assert.equal(resolveFact('event.session_id', mfs, session), null);
    assert.equal(resolveFact('event.undocumented_field', mfs, session), null);
    assert.equal(resolveFact('event.customer', mfs, session), null);
  });

  it('enforces window boundaries [t-W, t], includeCurrent flags, missing keys -> null, and latest_field null semantics', () => {
    const session = createTestSession([
      { account_id: 'A-1', customer_id: 'C-1', balance: 100000 },
      { account_id: 'A-2', customer_id: 'C-2', balance: 100000 },
    ]);

    // History events:
    // 1) Transfer at 22:00:00 (30m and 1s before 22:30:01 -> outside 30m window!) with memo "old memo"
    session.history.push({
      type: 'TRANSFER',
      ts: '2026-12-10T22:00:00+06:00',
      customer: CUST_1,
      account_id: 'A-1',
      amount: 4000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-CP', bank: 'B', name: 'N', first_seen: null },
      memo: 'old memo',
    });

    // 2) Transfer at 22:00:01 (exact boundary t - 30m for t = 22:30:01 -> INSIDE 30m window!) with memo: null
    session.history.push({
      type: 'TRANSFER',
      ts: '2026-12-10T22:00:01+06:00',
      customer: CUST_1,
      account_id: 'A-1',
      amount: 6000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-CP', bank: 'B', name: 'N', first_seen: null },
      memo: null,
    });

    // Current event at 22:30:01 from A-2 to same X-CP
    const curFromA2 = {
      type: 'TRANSFER',
      ts: '2026-12-10T22:30:01+06:00',
      customer: { ...CUST_1, id: 'C-2' },
      account_id: 'A-2',
      amount: 10000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-CP', bank: 'B', name: 'N', first_seen: null },
      memo: 'current',
    };

    // f.payers_60m excludes current event -> only A-1 (count = 1)
    assert.equal(resolveFact('f.payers_60m', curFromA2, session), 1);
    // f.senders_to_cp_60m & f.cp_senders_30m include current event -> A-1 and A-2 (count = 2)
    assert.equal(resolveFact('f.senders_to_cp_60m', curFromA2, session), 2);
    assert.equal(resolveFact('f.cp_senders_30m', curFromA2, session), 2);

    // Current event on A-1 at 22:30:01
    const curFromA1 = { ...curFromA2, customer: CUST_1, account_id: 'A-1' };
    // Exact boundary [22:00:01, 22:30:01]: event #1 (22:00:00) excluded, event #2 (6000) included!
    assert.equal(resolveFact('f.out_sum_30m', curFromA1, session), 6000);
    // f.out_sum_30m_inc includes current (6000 + 10000 = 16000)
    assert.equal(resolveFact('f.out_sum_30m_inc', curFromA1, session), 16000);
    // f.last_memo: latest earlier transfer on A-1 had memo: null -> must be null (NOT "old memo"!)
    assert.equal(resolveFact('f.last_memo', curFromA1, session), null);

    // Missing key on current event (§1.6 item 3): TRANSFER has no card_id -> f.card_30m MUST be null, NOT 0!
    assert.equal(resolveFact('f.card_30m', curFromA1, session), null);
    assert.equal(resolveFact('f.small_card_10m', curFromA1, session), null);
  });

  it('Trap #2: returns null (missing) for any undefined feature or unlisted sliding window', () => {
    const session = createTestSession();
    const tx = {
      type: 'TRANSFER',
      ts: '2026-12-10T22:30:00+06:00',
      customer: CUST_1,
      account_id: 'A-1',
      amount: 5000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null },
    };

    for (const fake of [
      'f.risk_score',
      'f.failed_logins_15m',
      'f.out_count_60m', // official is f.out_cnt_60m!
      'f.out_count_45m',
      'f.out_sum_45m',
      'f.card_count_20m',
      'txn.risk_level',
    ]) {
      assert.equal(resolveFact(fake, tx, session), null, `Expected null for ${fake}`);
    }
  });
});

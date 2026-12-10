'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { sessionStore } = require('../src/session/sessionStore');
const night0 = require('./fixtures/night0.json');

const BASE_CUSTOMER = {
  id: 'C-101',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 365,
  last_active_days: 0,
  avg_monthly_out: 0, // Spec §7.5: Can be 0
  home_geo: 'Dhaka',
};

function makeSessionStart(sessionId = 'S-TEST', overrides = {}) {
  return {
    session_id: sessionId,
    seq: 1,
    type: 'SESSION_START',
    ts: '2026-12-10T22:00:00+06:00',
    received_at: '2026-12-10T22:00:00+06:00',
    config: {
      night_start: '2026-12-10T22:00:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [
        { account_id: 'A-101', customer_id: 'C-101', balance: 100000 },
        { account_id: 'A-102', customer_id: 'C-102', balance: 50000 },
      ],
      rules: {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [],
      },
    },
    ...overrides,
  };
}

describe('Step 2: Request Schema, Session & Account Validation', () => {
  let server;
  let baseUrl;

  async function postDecide(payload) {
    const res = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    const body = await res.json();
    return { status: res.status, body };
  }

  before(async () => {
    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    sessionStore.clear();
  });

  after(async () => {
    sessionStore.clear();
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('accepts all 7 deliveries of Night 0 (P-03) without any 400 validation errors', async () => {
    for (const delivery of [...night0.deliveries].sort((a, b) => a.event.seq - b.event.seq)) {
      const { status } = await postDecide(delivery.event);
      assert.equal(status, 200, `Expected 200 for seq=${delivery.event.seq}`);
    }
  });

  it('accepts all 15 valid event types', async () => {
    assert.equal((await postDecide(makeSessionStart('S-ALL'))).status, 200);

    const validEvents = [
      {
        type: 'LOGIN',
        customer: BASE_CUSTOMER,
        device_id: 'D-1',
        geo: 'Dhaka',
        success: true,
      },
      {
        type: 'SIM_SWAP',
        customer: BASE_CUSTOMER,
      },
      {
        type: 'DEVICE_CHANGE',
        customer: BASE_CUSTOMER,
        old_device_id: 'D-1',
        new_device_id: 'D-2',
      },
      {
        type: 'PASSWORD_RESET',
        customer: BASE_CUSTOMER,
        device_id: 'D-2',
        method: 'SMS_OTP',
      },
      {
        type: 'BENEFICIARY_ADD',
        customer: BASE_CUSTOMER,
        beneficiary: { account_id: 'X-99', bank: 'BRAC', name: 'Rahim' },
      },
      {
        type: 'TRANSFER',
        customer: BASE_CUSTOMER,
        account_id: 'A-101',
        amount: 5000,
        rail: 'NPSB',
        device_id: 'D-2',
        geo: 'Dhaka',
        counterparty: {
          account_id: 'X-99',
          bank: 'BRAC',
          name: 'Rahim',
          first_seen: '2024-02-29', // leap year date
        },
      },
      {
        type: 'MFS_CASHOUT',
        customer: BASE_CUSTOMER,
        account_id: 'A-101',
        amount: 2000,
        agent_id: 'AG-1',
        geo: 'Dhaka',
        memo: null,
      },
      {
        type: 'CARD_TXN',
        customer: BASE_CUSTOMER,
        account_id: 'A-101',
        amount: 1200,
        card_id: 'CARD-1',
        merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
        entry_mode: 'POS',
      },
      {
        type: 'BILL_PAY',
        customer: BASE_CUSTOMER,
        account_id: 'A-101',
        amount: 800,
        biller_category: 'ELECTRICITY',
      },
      {
        type: 'SALARY_CREDIT',
        customer: BASE_CUSTOMER,
        account_id: 'A-101',
        amount: 45000,
        source: 'ByteCorp Ltd',
      },
      {
        type: 'REMITTANCE_IN',
        customer: BASE_CUSTOMER,
        account_id: 'A-101',
        amount: 60000,
        source_country: 'MY',
      },
      {
        type: 'ANALYST_VERDICT',
        ref_seq: 7,
        verdict: 'LEGIT',
      },
      {
        type: 'RULES_UPDATE',
        rules: {
          version: 'R-2',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [],
        },
      },
      {
        type: 'SESSION_END',
      },
    ];

    let seq = 2;
    for (const partial of validEvents) {
      const event = {
        session_id: 'S-ALL',
        seq: seq++,
        ts: '2026-12-10T22:15:00+06:00',
        received_at: '2026-12-10T22:15:01+06:00',
        ...partial,
      };
      const res = await postDecide(event);
      assert.equal(res.status, 200, `Failed on valid type ${partial.type}: ${JSON.stringify(res.body)}`);
    }
  });

  it('Trap #5: silently ignores undocumented extra JSON fields at root and nested blocks', async () => {
    const startWithExtras = makeSessionStart('S-EXTRA', {
      undocumented_root: 'ignore me',
      extra_nested: { foo: [1, 2, 3] },
    });
    startWithExtras.config.extra_cfg_key = true;
    startWithExtras.config.accounts[0].extra_acc_key = 'bonus';
    startWithExtras.config.rules.extra_rules_key = 999;
    startWithExtras.config.rules.default.extra_def_key = 'noop';

    assert.equal((await postDecide(startWithExtras)).status, 200);

    const transferWithExtras = {
      session_id: 'S-EXTRA',
      seq: 2,
      type: 'TRANSFER',
      ts: '2026-12-10T22:05:00+06:00',
      received_at: '2026-12-10T22:05:01+06:00',
      customer: { ...BASE_CUSTOMER, extra_cust: 'ignored' },
      account_id: 'A-101',
      amount: 1000,
      rail: 'INTERNAL',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: 'A-102',
        bank: 'Byte City Bank',
        name: 'Karim',
        first_seen: null,
        extra_cp: 42,
      },
      memo: '',
      surprise_field: 'should not cause 400',
    };
    assert.equal((await postDecide(transferWithExtras)).status, 200);
  });

  it('returns 400 UNKNOWN_TYPE for unknown string event types and INVALID_FIELD for non-string type', async () => {
    const unknown = await postDecide({
      session_id: 'S-1',
      seq: 1,
      type: 'WIRE_REFUND',
      ts: '2026-12-10T22:00:00+06:00',
      received_at: '2026-12-10T22:00:00+06:00',
    });
    assert.equal(unknown.status, 400);
    assert.deepEqual(unknown.body, { error: 'UNKNOWN_TYPE' });

    const nonStringType = await postDecide({
      session_id: 'S-1',
      seq: 1,
      type: 999,
      ts: '2026-12-10T22:00:00+06:00',
      received_at: '2026-12-10T22:00:00+06:00',
    });
    assert.equal(nonStringType.status, 400);
    assert.deepEqual(nonStringType.body, { error: 'INVALID_FIELD' });
  });

  it('returns 400 MISSING_FIELD when required fields are absent or null (including counterparty.first_seen key)', async () => {
    await postDecide(makeSessionStart('S-MISS'));

    // Absent envelope field
    const noTs = await postDecide({
      session_id: 'S-MISS',
      seq: 2,
      type: 'SESSION_END',
      received_at: '2026-12-10T22:10:00+06:00',
    });
    assert.equal(noTs.status, 400);
    assert.deepEqual(noTs.body, { error: 'MISSING_FIELD' });

    // Null required field
    const nullGeo = await postDecide({
      session_id: 'S-MISS',
      seq: 2,
      type: 'LOGIN',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: BASE_CUSTOMER,
      device_id: 'D-1',
      geo: null,
      success: true,
    });
    assert.equal(nullGeo.status, 400);
    assert.deepEqual(nullGeo.body, { error: 'MISSING_FIELD' });

    // Spec §7.6: counterparty.first_seen key omitted -> MISSING_FIELD
    const missingFirstSeenKey = await postDecide({
      session_id: 'S-MISS',
      seq: 2,
      type: 'TRANSFER',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: BASE_CUSTOMER,
      account_id: 'A-101',
      amount: 1000,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: 'X-5',
        bank: 'Eastern Bank',
        name: 'Payee',
        // first_seen intentionally omitted!
      },
    });
    assert.equal(missingFirstSeenKey.status, 400);
    assert.deepEqual(missingFirstSeenKey.body, { error: 'MISSING_FIELD' });
  });

  it('returns 400 INVALID_FIELD for bad types, booleans-as-numbers, non-positive amounts, bad enums, and bad timestamps/dates', async () => {
    await postDecide(makeSessionStart('S-INV'));

    const baseTransfer = {
      session_id: 'S-INV',
      seq: 2,
      type: 'TRANSFER',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: BASE_CUSTOMER,
      account_id: 'A-101',
      amount: 500,
      rail: 'NPSB',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: 'X-1',
        bank: 'Bank',
        name: 'Name',
        first_seen: null,
      },
    };

    const invalidCases = [
      { ...baseTransfer, amount: 0 },
      { ...baseTransfer, amount: -100 },
      { ...baseTransfer, amount: 99.5 },
      { ...baseTransfer, amount: '500' },
      { ...baseTransfer, amount: true }, // Trap #3: boolean is not integer
      { ...baseTransfer, rail: 'SWIFT' },
      { ...baseTransfer, memo: 12345 },
      { ...baseTransfer, ts: '2026-12-10T22:10:00Z' },
      { ...baseTransfer, ts: '2025-02-29T22:10:00+06:00' }, // 2025 not leap year
      { ...baseTransfer, ts: '2026-12-10T24:00:00+06:00' },
      {
        ...baseTransfer,
        counterparty: { ...baseTransfer.counterparty, first_seen: '2025-02-29' },
      },
      {
        ...baseTransfer,
        customer: { ...BASE_CUSTOMER, segment: 'VIP' },
      },
      {
        session_id: 'S-INV',
        seq: 2,
        type: 'LOGIN',
        ts: '2026-12-10T22:10:00+06:00',
        received_at: '2026-12-10T22:10:00+06:00',
        customer: BASE_CUSTOMER,
        device_id: 'D-1',
        geo: 'Dhaka',
        success: 1, // number is not boolean
      },
    ];

    for (const badEvent of invalidCases) {
      const res = await postDecide(badEvent);
      assert.equal(res.status, 400);
      assert.deepEqual(res.body, { error: 'INVALID_FIELD' });
    }
  });

  it('returns 400 UNKNOWN_SESSION when session has had no SESSION_START (and failed 400 SESSION_START leaves no session)', async () => {
    // Invalid SESSION_START (seq: 2) must change no state
    const badStart = await postDecide(makeSessionStart('S-GHOST', { seq: 2 }));
    assert.equal(badStart.status, 400);
    assert.deepEqual(badStart.body, { error: 'INVALID_FIELD' });

    // Subsequent event on S-GHOST must report UNKNOWN_SESSION
    const afterBadStart = await postDecide({
      session_id: 'S-GHOST',
      seq: 2,
      type: 'SESSION_END',
      ts: '2026-12-10T22:30:00+06:00',
      received_at: '2026-12-10T22:30:00+06:00',
    });
    assert.equal(afterBadStart.status, 400);
    assert.deepEqual(afterBadStart.body, { error: 'UNKNOWN_SESSION' });
  });

  it('returns 400 UNKNOWN_ACCOUNT for unknown source account or unknown INTERNAL counterparty account', async () => {
    await postDecide(makeSessionStart('S-ACC'));

    // Unknown source account_id on BILL_PAY
    const badSource = await postDecide({
      session_id: 'S-ACC',
      seq: 2,
      type: 'BILL_PAY',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: BASE_CUSTOMER,
      account_id: 'A-999',
      amount: 500,
      biller_category: 'GAS',
    });
    assert.equal(badSource.status, 400);
    assert.deepEqual(badSource.body, { error: 'UNKNOWN_ACCOUNT' });

    // Unknown counterparty.account_id on INTERNAL transfer
    const badInternalTarget = await postDecide({
      session_id: 'S-ACC',
      seq: 2,
      type: 'TRANSFER',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      customer: BASE_CUSTOMER,
      account_id: 'A-101',
      amount: 500,
      rail: 'INTERNAL',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: {
        account_id: 'A-999',
        bank: 'Byte City Bank',
        name: 'Missing Acc',
        first_seen: null,
      },
    });
    assert.equal(badInternalTarget.status, 400);
    assert.deepEqual(badInternalTarget.body, { error: 'UNKNOWN_ACCOUNT' });
  });
});

'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { SessionStore, sessionStore } = require('../src/session/sessionStore');
const { compileRuleset } = require('../src/compiler/ruleCompiler');
const { processEvent } = require('../src/engine/pipeline');
const night0 = require('./fixtures/night0.json');

const CUSTOMER = (id) => ({
  id,
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 400,
  last_active_days: 1,
  avg_monthly_out: 30000,
  home_geo: 'Dhaka',
});

const HOLD_RULE =
  'If the amount is at least 1000 Taka, hold it for the analysts as mule activity, and keep checking the rest.';
const FREEZE_RULE =
  "If the amount is at least 5000 Taka, decline it as an account takeover, freeze the account, and don't check any further rules.";

async function makeSession({ capacity = 5, balances = [100000, 50000], rules = [] } = {}) {
  const rawRules = {
    version: 'R-T',
    default: { decision: 'APPROVE', reason: 'NONE' },
    rules: rules.map((text, i) => ({ id: `R-${i + 1}`, priority: (i + 1) * 10, enabled: true, text })),
  };
  const compiled = await compileRuleset(rawRules);
  assert.equal(compiled.ok, true);
  const store = new SessionStore();
  return store.create(
    'S-PIPE',
    {
      night_start: '2026-12-10T22:00:00+06:00',
      night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: capacity,
      gap_timeout_ms: 1500,
      accounts: [
        { account_id: 'A-1', customer_id: 'C-1', balance: balances[0] },
        { account_id: 'A-2', customer_id: 'C-2', balance: balances[1] },
      ],
      rules: rawRules,
    },
    compiled.compiledRuleset
  );
}

let seqCounter = 1;
function ev(type, ts, extra) {
  seqCounter += 1;
  return { session_id: 'S-PIPE', seq: seqCounter, type, ts, received_at: ts, ...extra };
}
function transfer(ts, amount, o = {}) {
  return ev('TRANSFER', ts, {
    customer: CUSTOMER('C-1'),
    account_id: 'A-1',
    amount,
    rail: o.rail || 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: { account_id: o.cp || 'X-9', bank: 'B', name: 'N', first_seen: null },
  });
}
const verdict = (ts, ref_seq, v) => ev('ANALYST_VERDICT', ts, { ref_seq, verdict: v });

describe('Step 6: Bank Mechanics Decision Pipeline', () => {
  beforeEach(() => {
    seqCounter = 1;
  });

  it('step 1: SALARY_CREDIT / REMITTANCE_IN credit, APPROVE ["NONE"], no rules, even into a frozen account', async () => {
    const s = await makeSession({ rules: [FREEZE_RULE] });
    assert.equal(processEvent(s, transfer('2026-12-10T22:00:00+06:00', 6000)).actions.length, 1);
    assert.equal(s.accounts.get('A-1').frozen, true);
    const sal = processEvent(
      s,
      ev('SALARY_CREDIT', '2026-12-10T22:05:00+06:00', { customer: CUSTOMER('C-1'), account_id: 'A-1', amount: 7000, source: 'Corp' })
    );
    assert.equal(sal.decision, 'APPROVE');
    assert.deepEqual(sal.reason_codes, ['NONE']);
    assert.deepEqual(sal.matched_rules, []);
    assert.equal(sal.balance_after, 100000 + 7000);
    const rem = processEvent(
      s,
      ev('REMITTANCE_IN', '2026-12-10T22:06:00+06:00', { customer: CUSTOMER('C-1'), account_id: 'A-1', amount: 3000, source_country: 'MY' })
    );
    assert.equal(rem.balance_after, 110000);
  });

  it('steps 2-3: frozen account then insufficient funds (balance == amount is allowed); steps 2/3 have matched_rules [] and actions []', async () => {
    const s = await makeSession({ rules: [FREEZE_RULE], balances: [8000, 0] });
    const exact = processEvent(s, transfer('2026-12-10T22:00:00+06:00', 4000));
    assert.equal(exact.decision, 'APPROVE');
    assert.equal(exact.balance_after, 4000);

    const poor = processEvent(s, transfer('2026-12-10T22:01:00+06:00', 4001));
    assert.equal(poor.decision, 'DECLINE');
    assert.deepEqual(poor.reason_codes, ['INSUFFICIENT_FUNDS']);
    assert.deepEqual(poor.matched_rules, []);
    assert.deepEqual(poor.actions, []);
    assert.equal(poor.balance_after, 4000);

    // Funds are checked before the rules: a big transfer lacking funds does NOT freeze
    assert.equal(s.accounts.get('A-1').frozen, false);

    s.accounts.get('A-1').balance = 10000;
    const frz = processEvent(s, transfer('2026-12-10T22:02:00+06:00', 5000));
    assert.equal(frz.decision, 'DECLINE');
    assert.deepEqual(frz.reason_codes, ['ACCOUNT_TAKEOVER']);
    assert.deepEqual(frz.matched_rules, ['R-1']);
    assert.deepEqual(frz.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);
    assert.equal(frz.balance_after, 10000); // DECLINE changes nothing

    const after = processEvent(s, transfer('2026-12-10T22:03:00+06:00', 10));
    assert.equal(after.decision, 'DECLINE');
    assert.deepEqual(after.reason_codes, ['ACCOUNT_FROZEN']);
    assert.deepEqual(after.matched_rules, []);
    assert.deepEqual(after.actions, []);
  });

  it('step 5: hold capacity is per Dhaka clock hour, only final HOLDs use it, matched_rules stays', async () => {
    const s = await makeSession({ capacity: 1, rules: [HOLD_RULE] });
    const h1 = processEvent(s, transfer('2026-12-10T22:10:00+06:00', 2000));
    assert.equal(h1.decision, 'HOLD');
    assert.equal(h1.balance_after, 98000);

    const h2 = processEvent(s, transfer('2026-12-10T22:50:00+06:00', 3000));
    assert.equal(h2.decision, 'APPROVE');
    assert.deepEqual(h2.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
    assert.deepEqual(h2.matched_rules, ['R-1']);
    assert.equal(h2.balance_after, 95000);

    // New Dhaka hour -> fresh capacity
    const h3 = processEvent(s, transfer('2026-12-10T23:00:00+06:00', 1500));
    assert.equal(h3.decision, 'HOLD');

    // Resolving a hold never gives capacity back
    processEvent(s, verdict('2026-12-10T23:01:00+06:00', 2, 'FRAUD'));
    const h4 = processEvent(s, transfer('2026-12-10T22:55:00+06:00', 1200));
    assert.equal(h4.decision, 'APPROVE');
    assert.deepEqual(h4.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
  });

  it('capacity 0 turns every HOLD into APPROVE with HOLD_CAPACITY_EXCEEDED', async () => {
    const s = await makeSession({ capacity: 0, rules: [HOLD_RULE] });
    const r = processEvent(s, transfer('2026-12-10T22:10:00+06:00', 2000));
    assert.equal(r.decision, 'APPROVE');
    assert.deepEqual(r.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
  });

  it('INTERNAL transfers: approve credits receiver now; held credits only after LEGIT', async () => {
    const s = await makeSession({ rules: [] });
    const ok = processEvent(s, transfer('2026-12-10T22:00:00+06:00', 4000, { rail: 'INTERNAL', cp: 'A-2' }));
    assert.equal(ok.decision, 'APPROVE');
    assert.equal(s.accounts.get('A-2').balance, 54000);

    const s2 = await makeSession({ rules: [HOLD_RULE] });
    const heldEvent = transfer('2026-12-10T22:00:00+06:00', 4000, { rail: 'INTERNAL', cp: 'A-2' });
    const held = processEvent(s2, heldEvent);
    assert.equal(held.decision, 'HOLD');
    assert.equal(s2.accounts.get('A-2').balance, 50000);
    const legit = processEvent(s2, verdict('2026-12-10T22:05:00+06:00', heldEvent.seq, 'LEGIT'));
    assert.deepEqual(legit, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
    assert.equal(s2.accounts.get('A-2').balance, 54000);
    assert.equal(s2.accounts.get('A-1').balance, 96000);
  });

  it('analyst verdicts: FRAUD releases, LEGIT captures, repeats / non-holds / future / unknown do nothing', async () => {
    const s = await makeSession({ rules: [HOLD_RULE] });
    processEvent(s, transfer('2026-12-10T22:00:00+06:00', 2000)); // seq 2 HOLD, balance 98000
    processEvent(s, verdict('2026-12-10T22:01:00+06:00', 2, 'FRAUD')); // released
    assert.equal(s.accounts.get('A-1').balance, 100000);
    processEvent(s, verdict('2026-12-10T22:02:00+06:00', 2, 'FRAUD')); // repeat: nothing
    processEvent(s, verdict('2026-12-10T22:03:00+06:00', 2, 'LEGIT')); // already resolved: nothing
    assert.equal(s.accounts.get('A-1').balance, 100000);

    processEvent(s, transfer('2026-12-10T22:04:00+06:00', 500)); // seq 6 APPROVE (below hold rule)
    processEvent(s, verdict('2026-12-10T22:05:00+06:00', 6, 'FRAUD')); // not a HOLD
    processEvent(s, verdict('2026-12-10T22:05:30+06:00', 999, 'LEGIT')); // never processed / future
    assert.equal(s.accounts.get('A-1').balance, 99500);

    processEvent(s, transfer('2026-12-10T22:06:00+06:00', 3000)); // seq 9 HOLD
    processEvent(s, verdict('2026-12-10T22:07:00+06:00', 9, 'LEGIT')); // captured
    assert.equal(s.accounts.get('A-1').balance, 96500);
  });

  it('FRAUD verdict marks the payee a fraudster whatever was decided; counterparty.confirmed_fraud turns true', async () => {
    const s = await makeSession({
      rules: [
        'If the analysts have confirmed this payee as a fraudster, decline it as mule activity, and keep checking the rest.',
      ],
    });
    const first = processEvent(s, transfer('2026-12-10T22:00:00+06:00', 800, { cp: 'X-BAD' })); // APPROVE
    assert.equal(first.decision, 'APPROVE');
    assert.deepEqual(first.facts, { 'counterparty.confirmed_fraud': false });
    processEvent(s, verdict('2026-12-10T22:01:00+06:00', 2, 'FRAUD')); // not a hold, still marks payee
    const second = processEvent(s, transfer('2026-12-10T22:02:00+06:00', 800, { cp: 'X-BAD' }));
    assert.equal(second.decision, 'DECLINE');
    assert.deepEqual(second.reason_codes, ['MULE_ACTIVITY']);
    assert.deepEqual(second.facts, { 'counterparty.confirmed_fraud': true });
    const other = processEvent(s, transfer('2026-12-10T22:03:00+06:00', 800, { cp: 'X-OK' }));
    assert.equal(other.decision, 'APPROVE');
  });
});

describe('Step 6: HTTP integration — Night 0 (P-03) in seq order', () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });
  beforeEach(() => sessionStore.clear());
  after(async () => {
    sessionStore.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('answers every Night 0 event with the exact expected status and body (sent in seq order)', async () => {
    const ordered = [...night0.deliveries].sort((a, b) => a.event.seq - b.event.seq);
    for (const d of ordered) {
      const res = await fetch(`${baseUrl}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(d.event),
      });
      assert.equal(res.status, d.status, `status of seq ${d.event.seq}`);
      const body = await res.json();
      const expected = d.body;
      assert.equal(body.decision, expected.decision, `decision seq ${d.event.seq}`);
      assert.deepEqual(body.reason_codes, expected.reason_codes);
      assert.deepEqual(body.matched_rules, expected.matched_rules);
      assert.deepEqual(body.actions, expected.actions);
      if (expected.balance_after !== undefined) {
        assert.equal(body.balance_after, expected.balance_after);
        assert.deepEqual(body.facts, expected.facts);
        assert.equal(typeof body.explanation, 'string');
      }
    }
  });

  it('SESSION_START with an uncompilable rule: 422, night exists with no rules (default applies); RULES_UPDATE failure keeps the previous ruleset', async () => {
    const start = JSON.parse(JSON.stringify(night0.deliveries[0].event));
    start.session_id = 'S-422';
    start.config.rules.rules[0].text = 'Total gibberish that is not a rule.';
    const post = async (e) => {
      const r = await fetch(`${baseUrl}/decide`, { method: 'POST', body: JSON.stringify(e) });
      return { status: r.status, body: await r.json() };
    };
    assert.deepEqual(await post(start), { status: 422, body: { error: 'COMPILATION_FAILED' } });

    const t = JSON.parse(JSON.stringify(night0.deliveries.find((d) => d.event.seq === 6).event));
    t.session_id = 'S-422';
    t.seq = 2;
    const r = await post(t);
    assert.equal(r.status, 200);
    assert.equal(r.body.decision, 'APPROVE');
    assert.deepEqual(r.body.matched_rules, []);

    const upd = { session_id: 'S-422', seq: 3, type: 'RULES_UPDATE', ts: '2026-12-10T23:25:00+06:00', received_at: '2026-12-10T23:25:00+06:00', rules: night0.deliveries.find((d) => d.event.seq === 5).event.rules };
    assert.equal((await post(upd)).status, 200);
    const bad = { ...upd, seq: 4, ts: '2026-12-10T23:26:00+06:00', received_at: '2026-12-10T23:26:00+06:00', rules: { ...upd.rules, rules: [{ id: 'R-X', priority: 1, enabled: true, text: 'nonsense' }] } };
    assert.deepEqual(await post(bad), { status: 422, body: { error: 'COMPILATION_FAILED' } });
  });
});

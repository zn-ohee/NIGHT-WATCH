'use strict';

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { sessionStore } = require('../src/session/sessionStore');
const night0 = require('./fixtures/night0.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (o) => JSON.parse(JSON.stringify(o));

const CUSTOMER = {
  id: 'C-1',
  segment: 'SALARIED',
  age_band: '26-35',
  account_age_days: 400,
  last_active_days: 1,
  avg_monthly_out: 30000,
  home_geo: 'Dhaka',
};

function start(sessionId, { gap = 300, balance = 100000, rules = [] } = {}) {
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
      gap_timeout_ms: gap,
      accounts: [
        { account_id: 'A-1', customer_id: 'C-1', balance },
        { account_id: 'A-2', customer_id: 'C-2', balance: 5000 },
      ],
      rules: {
        version: 'R-1',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: rules.map((text, i) => ({ id: `R-${i + 1}`, priority: 10 * (i + 1), enabled: true, text })),
      },
    },
  };
}

function transfer(sessionId, seq, amount, extra = {}) {
  const sec = String(seq % 60).padStart(2, '0');
  const min = String(Math.floor(seq / 60)).padStart(2, '0');
  return {
    session_id: sessionId,
    seq,
    type: 'TRANSFER',
    ts: `2026-12-10T22:${min}:${sec}+06:00`,
    received_at: `2026-12-10T22:${min}:${sec}+06:00`,
    customer: CUSTOMER,
    account_id: 'A-1',
    amount,
    rail: 'NPSB',
    device_id: 'D-1',
    geo: 'Dhaka',
    counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: '2025-01-01' },
    ...extra,
  };
}

describe('Step 7: Sequencer, Idempotency, Concurrency & Isolation', () => {
  let server;
  let baseUrl;

  async function post(payload) {
    const res = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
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
  beforeEach(() => sessionStore.clear());
  after(async () => {
    sessionStore.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  });

  it('replays Night 0 (P-03) exactly as the grader sends it, including the out-of-order wave [4, 3]', async () => {
    const deliveries = night0.deliveries;
    let i = 0;
    while (i < deliveries.length) {
      const d = deliveries[i];
      if (d.wave === 'ooo') {
        // Collect the whole wave, sort by night0.waves[block].order ([4, 3]), and fire with <= 100 ms stagger.
        const blockIdx = d.block ?? 0;
        const wave = [];
        while (i < deliveries.length && deliveries[i].wave === 'ooo' && (deliveries[i].block ?? 0) === blockIdx) {
          wave.push(deliveries[i++]);
        }
        const waveOrder = night0.waves?.[blockIdx]?.order;
        if (Array.isArray(waveOrder)) {
          wave.sort((a, b) => waveOrder.indexOf(a.event.seq) - waveOrder.indexOf(b.event.seq));
        }
        assert.deepEqual(wave.map((w) => w.event.seq), [4, 3]);

        const promises = [];
        for (const w of wave) {
          promises.push(post(w.event).then((r) => ({ r, w })));
          await sleep(40);
        }
        for (const { r, w } of await Promise.all(promises)) {
          assert.equal(r.status, w.status, `status seq ${w.event.seq}`);
          assert.deepEqual(r.body, w.body, `body seq ${w.event.seq}`);
        }
        continue;
      }
      const r = await post(d.event);
      assert.equal(r.status, d.status, `status seq ${d.event.seq}`);
      const { explanation, ...rest } = r.body;
      const { explanation: _e, ...expectedRest } = d.body;
      assert.deepEqual(rest, expectedRest, `body seq ${d.event.seq}`);
      if (d.body.explanation !== undefined) assert.equal(typeof explanation, 'string');
      i += 1;
    }

    // Duplicates answer exactly the first response; payload change -> 409 PAYLOAD_MISMATCH
    const seq6 = deliveries.find((d) => d.event.seq === 6);
    const dup = await post(seq6.event);
    assert.equal(dup.status, 200);
    assert.equal(dup.body.decision, 'HOLD');
    assert.equal(dup.body.balance_after, 65000);
    const changed = clone(seq6.event);
    changed.amount = 15001;
    assert.deepEqual(await post(changed), { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    assert.equal((await post(deliveries[0].event)).status, 200);
  });

  it('a duplicate answers the first response even after the rules changed, and key order does not matter', async () => {
    await post(start('S-DUP'));
    const t = transfer('S-DUP', 2, 2000);
    const first = await post(t);
    assert.equal(first.body.decision, 'APPROVE');

    const update = {
      session_id: 'S-DUP',
      seq: 3,
      type: 'RULES_UPDATE',
      ts: '2026-12-10T22:10:00+06:00',
      received_at: '2026-12-10T22:10:00+06:00',
      rules: {
        version: 'R-2',
        default: { decision: 'DECLINE', reason: 'NONE' },
        rules: [],
      },
    };
    assert.equal((await post(update)).status, 200);

    const reordered = {};
    for (const k of Object.keys(t).reverse()) reordered[k] = t[k];
    const again = await post(reordered);
    assert.deepEqual(again, first);
  });

  it('gives up a missing seq after gap_timeout_ms, then answers its late copy with 409 STALE_SEQ', async () => {
    await post(start('S-GAP', { gap: 300 }));
    const t0 = Date.now();
    const r3 = await post(transfer('S-GAP', 3, 1000));
    const waited = Date.now() - t0;
    assert.equal(r3.status, 200);
    assert.equal(r3.body.balance_after, 99000);
    assert.ok(waited >= 250, `held for ${waited} ms`);
    assert.ok(waited < 2000, `held for ${waited} ms`);

    assert.deepEqual(await post(transfer('S-GAP', 2, 500)), { status: 409, body: { error: 'STALE_SEQ' } });
    // The night continues normally
    const r4 = await post(transfer('S-GAP', 4, 1000));
    assert.equal(r4.body.balance_after, 98000);
  });

  it('holds buffered events until the gap fills; duplicates of a buffered event share one processing', async () => {
    await post(start('S-BUF', { gap: 3000 }));
    const p3a = post(transfer('S-BUF', 3, 1000));
    await sleep(20);
    const p3b = post(transfer('S-BUF', 3, 1000));
    await sleep(20);
    const mismatch = await post(transfer('S-BUF', 3, 9999));
    assert.deepEqual(mismatch, { status: 409, body: { error: 'PAYLOAD_MISMATCH' } });

    const r2 = await post(transfer('S-BUF', 2, 500));
    const [r3a, r3b] = await Promise.all([p3a, p3b]);
    assert.equal(r2.body.balance_after, 99500);
    assert.deepEqual(r3a, r3b);
    assert.equal(r3a.body.balance_after, 98500); // debited once
  });

  it('an invalid (400) event does not take its seq turn: the valid one is processed with no gap wait', async () => {
    await post(start('S-INV', { gap: 3000 }));
    const bad = transfer('S-INV', 2, 1000);
    delete bad.geo;
    assert.deepEqual(await post(bad), { status: 400, body: { error: 'MISSING_FIELD' } });
    const t0 = Date.now();
    const ok = await post(transfer('S-INV', 2, 1000));
    assert.equal(ok.status, 200);
    assert.ok(Date.now() - t0 < 1000);
  });

  it('a 422 takes its turn and its duplicate gets the same 422', async () => {
    const s = start('S-422', { rules: ['This sentence is not a rule at all.'] });
    assert.deepEqual(await post(s), { status: 422, body: { error: 'COMPILATION_FAILED' } });
    assert.deepEqual(await post(s), { status: 422, body: { error: 'COMPILATION_FAILED' } });
    const t = await post(transfer('S-422', 2, 1000));
    assert.equal(t.status, 200);
    assert.equal(t.body.decision, 'APPROVE');
  });

  it('rush hour: 30 concurrent, shuffled withdrawals on one account never overdraw and follow seq order', async () => {
    await post(start('S-RUSH', { balance: 100000, gap: 1500 }));
    const seqs = Array.from({ length: 30 }, (_, k) => k + 2);
    for (let k = seqs.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [seqs[k], seqs[j]] = [seqs[j], seqs[k]];
    }
    const results = await Promise.all(seqs.map((s) => post(transfer('S-RUSH', s, 10000)).then((r) => [s, r])));
    results.sort((a, b) => a[0] - b[0]);
    results.forEach(([s, r]) => {
      assert.equal(r.status, 200);
      if (s <= 11) {
        assert.equal(r.body.decision, 'APPROVE', `seq ${s}`);
        assert.equal(r.body.balance_after, 100000 - (s - 1) * 10000);
      } else {
        assert.equal(r.body.decision, 'DECLINE', `seq ${s}`);
        assert.deepEqual(r.body.reason_codes, ['INSUFFICIENT_FUNDS']);
        assert.equal(r.body.balance_after, 0);
      }
    });
  });

  it('isolation: concurrent nights with the same account ids never share state', async () => {
    await Promise.all([post(start('S-ISO-1', { balance: 10000 })), post(start('S-ISO-2', { balance: 10000 }))]);
    const a = await post(transfer('S-ISO-1', 2, 7000));
    const b = await post(transfer('S-ISO-2', 2, 3000));
    assert.equal(a.body.balance_after, 3000);
    assert.equal(b.body.balance_after, 7000);
    assert.deepEqual(await post(transfer('S-ISO-3', 2, 1)), { status: 400, body: { error: 'UNKNOWN_SESSION' } });
  });

  it('multi-gap burst: 6 separate dropped events in a simultaneous burst all resolve in ~1 gap_timeout_ms (never stacking past 8s)', async () => {
    await post(start('S-MULTIGAP', { gap: 400, balance: 100000 }));
    const t0 = Date.now();
    // Drop seq 2, 4, 6, 8, 10, 12; send seq 3, 5, 7, 9, 11, 13 simultaneously
    const arrivedSeqs = [3, 5, 7, 9, 11, 13];
    const responses = await Promise.all(
      arrivedSeqs.map((s) => post(transfer('S-MULTIGAP', s, 5000)))
    );
    const totalElapsed = Date.now() - t0;
    // Must complete in ~400ms (1 gap window), NOT 6 * 400 = 2400ms!
    assert.ok(totalElapsed >= 350 && totalElapsed < 1200, `Expected ~400ms, got ${totalElapsed}ms`);
    responses.forEach((res, idx) => {
      assert.equal(res.status, 200);
      assert.equal(res.body.balance_after, 100000 - (idx + 1) * 5000);
    });
    // Late copy of dropped seq 8 gets 409 STALE_SEQ
    assert.deepEqual(await post(transfer('S-MULTIGAP', 8, 5000)), {
      status: 409,
      body: { error: 'STALE_SEQ' },
    });
  });
});

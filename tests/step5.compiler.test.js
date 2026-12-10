'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  compileRuleset,
  clearRuleCompilerCache,
} = require('../src/compiler/ruleCompiler');
const { evaluateRuleset } = require('../src/engine/evaluator');
const { SessionStore } = require('../src/session/sessionStore');
const night0 = require('./fixtures/night0.json');

describe('Step 5: Spoken-English Rule Compiler (§1.7 & §1.8)', () => {
  beforeEach(() => {
    clearRuleCompilerCache();
  });

  it('compiles Night 0 (P-03) R-1 and R-2 spoken-English rulesets to the exact official ASTs and produces exact seq=6 output', async () => {
    const startEvent = night0.deliveries[0].event;
    const updateEvent = night0.deliveries.find((d) => d.event.seq === 5).event;

    const r1Res = await compileRuleset(startEvent.config.rules);
    assert.equal(r1Res.ok, true);
    assert.equal(r1Res.compiledRuleset.rules.length, 1);
    assert.deepEqual(r1Res.compiledRuleset.rules[0], {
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
    });

    const r2Res = await compileRuleset(updateEvent.rules);
    assert.equal(r2Res.ok, true);
    assert.deepEqual(r2Res.compiledRuleset.rules, [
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
        then: {
          decision: 'HOLD',
          reason: 'ACCOUNT_TAKEOVER',
          freeze: false,
        },
        stop: false,
      },
    ]);

    // End-to-end evaluation of compiled R-2 on Night 0 seq=6
    const store = new SessionStore();
    const session = store.create(startEvent.session_id, startEvent.config, r2Res.compiledRuleset);
    const bySeq = new Map(night0.deliveries.map((d) => [d.event.seq, d.event]));
    for (let s = 1; s <= 5; s++) {
      session.history.push(bySeq.get(s));
    }
    const evalOut = evaluateRuleset(r2Res.compiledRuleset, bySeq.get(6), session);
    const expected = night0.deliveries.find((d) => d.event.seq === 6).body;
    assert.equal(evalOut.decision, expected.decision);
    assert.deepEqual(evalOut.reason_codes, expected.reason_codes);
    assert.deepEqual(evalOut.matched_rules, expected.matched_rules);
    assert.deepEqual(evalOut.facts, expected.facts);
  });

  it('compiles strict type annotations ("the number 1", "the string \\"7000\\""), published enum paraphrases, and quoted keywords/Bangla', async () => {
    const rs = await compileRuleset({
      version: 'R-TYPES',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-1',
          priority: 10,
          enabled: true,
          text: 'If whether the payee is new equals the number 1, decline it as an account takeover, and don\'t check any further rules.',
        },
        {
          id: 'R-2',
          priority: 20,
          enabled: true,
          text: 'If the amount is equal to the string "7000", hold it for the analysts as mule activity, and keep checking the rest.',
        },
        {
          id: 'R-3',
          priority: 30,
          enabled: true,
          text: 'If it is sent by RTGS, the customer is an elderly customer, and the customer is aged 60 or more, hold it as a social engineering scam, and keep checking the rest.',
        },
        {
          id: 'R-4',
          priority: 40,
          enabled: true,
          text: 'Approve it with no fraud reason, and don\'t check any further rules, when the memo contains any of these, ignoring case: "approve", "decline", "ক্যাশ".',
        },
      ],
    });

    assert.equal(rs.ok, true);
    const [r1, r2, r3, r4] = rs.compiledRuleset.rules;

    assert.deepEqual(r1.when, { fact: 'counterparty.is_new', op: 'eq', value: 1 });
    assert.deepEqual(r2.when, { fact: 'event.amount', op: 'eq', value: '7000' });
    assert.deepEqual(r3.when, {
      all: [
        { fact: 'event.rail', op: 'eq', value: 'RTGS' },
        { fact: 'event.customer.segment', op: 'eq', value: 'ELDERLY' },
        { fact: 'event.customer.age_band', op: 'eq', value: '60+' },
      ],
    });
    assert.equal(r3.then.reason, 'SOCIAL_ENGINEERING_SCAM');
    assert.deepEqual(r4.when, {
      fact: 'event.memo',
      op: 'contains_any',
      value: ['approve', 'decline', 'ক্যাশ'],
    });
    assert.equal(r4.then.decision, 'APPROVE');
    assert.equal(r4.then.reason, 'NONE');
  });

  it('compiles nested both/either/not scopes, empty lists, empty all/any groups, and is_missing accurately', async () => {
    const rs = await compileRuleset({
      version: 'R-NEST',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-NOT-ALL',
          priority: 10,
          enabled: true,
          text: 'If it is not the case that both the merchant\'s country is none of these: "BD" and the card was used online, approve it with no fraud reason, and keep checking the rest.',
        },
        {
          id: 'R-NOT-LEAF-AND',
          priority: 20,
          enabled: true,
          text: 'If it is not the case that the memo is missing or null, and either the transfer rail is one of an empty list of values, which is never true or all of an empty list of conditions are met, which is always true, hold it as dormant reactivation, and don\'t check any further rules.',
        },
      ],
    });

    assert.equal(rs.ok, true);
    const [rNotAll, rNotLeaf] = rs.compiledRuleset.rules;

    assert.deepEqual(rNotAll.when, {
      not: {
        all: [
          { fact: 'event.merchant.country', op: 'not_in', value: ['BD'] },
          { fact: 'event.entry_mode', op: 'eq', value: 'ONLINE' },
        ],
      },
    });

    assert.deepEqual(rNotLeaf.when, {
      all: [
        { not: { fact: 'event.memo', op: 'is_missing', value: null } },
        {
          any: [
            { fact: 'event.rail', op: 'in', value: [] },
            { all: [] },
          ],
        },
      ],
    });
    assert.equal(rNotLeaf.then.reason, 'DORMANT_REACTIVATION');
  });

  it('disambiguates tricky feature windows and handles Trap #2 intentional undefined features without 422', async () => {
    const rs = await compileRuleset({
      version: 'R-FEATS',
      default: { decision: 'APPROVE', reason: 'NONE' },
      rules: [
        {
          id: 'R-CARDS',
          priority: 10,
          enabled: true,
          text: 'If all of these: the number of earlier card payments of the same card in the 5 minutes before this event is at least 3, the number of earlier card payments of the same card whose amount is at most 100 in the 10 minutes before this event is at least 2, and the largest amount among the earlier card payments of the same card in the 120 minutes before this event (the current event also counts) is more than 10000, decline it as card testing, and don\'t check any further rules.',
        },
        {
          id: 'R-SENDERS',
          priority: 20,
          enabled: true,
          text: 'If either the number of different accounts among the earlier transfers to the same payee account in the 60 minutes before this event is at least 4 or the number of different accounts among the earlier transfers to the same payee account in the 60 minutes before this event (the current event also counts) is at least 5, hold it as mule activity, and keep checking the rest.',
        },
        {
          id: 'R-TRAP2',
          priority: 30,
          enabled: true,
          text: 'If the customer\'s risk score is at least 80, or the customer has failed to log in 3 or more times in the 15 minutes before this event, decline it as an account takeover, and don\'t check any further rules.',
        },
      ],
    });

    assert.equal(rs.ok, true);
    const [rCards, rSenders, rTrap2] = rs.compiledRuleset.rules;

    assert.deepEqual(rCards.when, {
      all: [
        { fact: 'f.card_cnt_5m', op: 'gte', value: 3 },
        { fact: 'f.small_card_10m', op: 'gte', value: 2 },
        { fact: 'f.card_max_120m', op: 'gt', value: 10000 },
      ],
    });

    assert.deepEqual(rSenders.when, {
      any: [
        { fact: 'f.payers_60m', op: 'gte', value: 4 },
        { fact: 'f.senders_to_cp_60m', op: 'gte', value: 5 },
      ],
    });

    // Trap #2: must compile cleanly (NOT 422), using undefined placeholder facts that resolve to null/false
    assert.ok(rTrap2.when.any[0].fact.startsWith('__undefined__.'));
    assert.ok(rTrap2.when.any[1].fact.startsWith('__undefined__.'));
  });

  it('returns 422 COMPILATION_FAILED on malformed/uncompilable rule texts (§1.8)', async () => {
    const badTexts = [
      'Completely gibberish non-rule sentence.',
      // Missing stop clause
      'If the amount is at least 50000 Taka, decline it as an account takeover.',
      // Freeze on HOLD (only valid on DECLINE)
      'If the amount is at least 50000 Taka, hold it as an account takeover, freeze the account, and keep checking the rest.',
      // Unclosed quote
      'If the memo equals "unclosed string, decline it as mule activity, and keep checking the rest.',
    ];

    for (const text of badTexts) {
      const res = await compileRuleset({
        version: 'R-BAD',
        default: { decision: 'APPROVE', reason: 'NONE' },
        rules: [{ id: 'R-1', priority: 10, enabled: true, text }],
      });
      assert.equal(res.ok, false, `Expected 422 for: ${text}`);
      assert.equal(res.status, 422);
      assert.equal(res.error, 'COMPILATION_FAILED');
    }
  });
});

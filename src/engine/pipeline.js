'use strict';

const { MONEY_IN_TYPES, MONEY_EVENT_TYPES } = require('../constants/keywords');
const { parseDhakaTimestamp } = require('../utils/time');
const { evaluateRuleset } = require('./evaluator');

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function toJsonInt(val) {
  if (typeof val === 'bigint') {
    return val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT ? Number(val) : val;
  }
  return val;
}

function toBigInt(val) {
  return typeof val === 'bigint' ? val : BigInt(val);
}

const ACK_BODY = () => ({
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
});

/**
 * Stores a valid, non-duplicate processed event: it joins the night's history
 * (Rule Language §1.6 item 1) and the seq lookup used by ANALYST_VERDICT.
 */
function recordEvent(session, event) {
  session.history.push(event);
  session.eventsBySeq.set(event.seq, event);
  session.updatedAt = Date.now();
}

function describeFacts(facts) {
  const parts = Object.keys(facts).map((k) => `${k}=${typeof facts[k] === 'bigint' ? facts[k].toString() : JSON.stringify(facts[k])}`);
  return parts.length ? `; facts: ${parts.join(', ')}` : '';
}

/**
 * Problem Statement §10.2 — the decision pipeline for one valid, new money event.
 * Steps 1-3 end the pipeline immediately; steps 4-7 always run together.
 */
function processMoneyEvent(session, event) {
  const account = session.accounts.get(event.account_id);

  // ---- Step 1: money coming in (always credited, even into a frozen account; no rules) ----
  if (MONEY_IN_TYPES.has(event.type)) {
    account.balance = toJsonInt(toBigInt(account.balance) + toBigInt(event.amount));
    return {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: toJsonInt(account.balance),
      facts: {},
      explanation: `APPROVE: ${event.type} of ${event.amount} Taka credited to ${event.account_id}; money coming in is always credited and never runs the rules.`,
    };
  }

  // ---- Step 2: frozen account ----
  if (account.frozen) {
    return {
      decision: 'DECLINE',
      reason_codes: ['ACCOUNT_FROZEN'],
      matched_rules: [],
      actions: [],
      balance_after: toJsonInt(account.balance),
      facts: {},
      explanation: `DECLINE (ACCOUNT_FROZEN): account ${event.account_id} is frozen for the rest of the night.`,
    };
  }

  // ---- Step 3: funds ----
  if (toBigInt(account.balance) < toBigInt(event.amount)) {
    return {
      decision: 'DECLINE',
      reason_codes: ['INSUFFICIENT_FUNDS'],
      matched_rules: [],
      actions: [],
      balance_after: toJsonInt(account.balance),
      facts: {},
      explanation: `DECLINE (INSUFFICIENT_FUNDS): available balance ${account.balance} is lower than the amount ${event.amount}.`,
    };
  }

  // ---- Step 4: rule engine (account.balance is read BEFORE any money effect of this event) ----
  const result = evaluateRuleset(session.liveRuleset, event, session);
  let decision = result.decision;
  let reasonCodes = result.reason_codes;
  const matchedRules = result.matched_rules;

  // ---- Step 5: hold capacity (Dhaka clock hour in which the held event happened) ----
  const hourKey = parseDhakaTimestamp(event.ts).dhakaHourKey;
  if (decision === 'HOLD') {
    const used = session.holdsUsedPerHour.get(hourKey) || 0;
    if (used >= session.config.hold_capacity_per_hour) {
      decision = 'APPROVE';
      reasonCodes = ['HOLD_CAPACITY_EXCEEDED'];
    } else {
      // Only FINAL holds use capacity; capacity never comes back during that hour.
      session.holdsUsedPerHour.set(hourKey, used + 1);
    }
  }

  // ---- Step 6: freeze ----
  const actions = [];
  if (decision === 'DECLINE' && result.shouldFreeze) {
    actions.push({ type: 'FREEZE', account_id: event.account_id });
    account.frozen = true;
  }

  // ---- Step 7: apply the money effect ----
  if (decision === 'APPROVE') {
    account.balance = toJsonInt(toBigInt(account.balance) - toBigInt(event.amount));
    if (event.type === 'TRANSFER' && event.rail === 'INTERNAL') {
      const receiver = session.accounts.get(event.counterparty.account_id);
      if (receiver) receiver.balance = toJsonInt(toBigInt(receiver.balance) + toBigInt(event.amount));
    }
  } else if (decision === 'HOLD') {
    account.balance = toJsonInt(toBigInt(account.balance) - toBigInt(event.amount)); // reservation lowers the available balance
    session.holdsBySeq.set(event.seq, {
      seq: event.seq,
      account_id: event.account_id,
      amount: event.amount,
      type: event.type,
      rail: event.type === 'TRANSFER' ? event.rail : null,
      counterparty_account_id:
        event.type === 'TRANSFER' ? event.counterparty.account_id : null,
      open: true,
    });
  }

  const body = {
    decision,
    reason_codes: reasonCodes,
    matched_rules: matchedRules,
    actions,
    balance_after: toJsonInt(account.balance),
    facts: result.facts,
    explanation:
      `${decision} (${reasonCodes.join(', ')})` +
      (matchedRules.length ? ` by ${matchedRules.join(', ')}` : ' with no matching rule (ruleset default applied)') +
      (reasonCodes[0] === 'HOLD_CAPACITY_EXCEEDED'
        ? `; the rules said HOLD but this hour's analyst capacity (${session.config.hold_capacity_per_hour}) was already used`
        : '') +
      (actions.length ? `; account ${event.account_id} frozen` : '') +
      describeFacts(result.facts) +
      '.',
  };
  return body;
}

/**
 * Problem Statement §10.4 — analyst verdict on an earlier event.
 * The response is always the plain ACK; only money/payee state may change.
 */
function processAnalystVerdict(session, event) {
  const ref = session.eventsBySeq.get(event.ref_seq);

  // A FRAUD verdict on a processed TRANSFER marks its payee a fraudster, whatever was decided.
  if (event.verdict === 'FRAUD' && ref && ref.type === 'TRANSFER') {
    session.confirmedFraudPayees.add(ref.counterparty.account_id);
  }

  const hold = session.holdsBySeq.get(event.ref_seq);
  if (hold && hold.open) {
    hold.open = false;
    const account = session.accounts.get(hold.account_id);
    if (event.verdict === 'FRAUD') {
      account.balance = toJsonInt(toBigInt(account.balance) + toBigInt(hold.amount)); // released back to the sender
    } else if (event.verdict === 'LEGIT') {
      // captured: reservation becomes a final debit (already deducted);
      // an INTERNAL transfer credits the receiving account now.
      if (hold.type === 'TRANSFER' && hold.rail === 'INTERNAL') {
        const receiver = session.accounts.get(hold.counterparty_account_id);
        if (receiver) receiver.balance = toJsonInt(toBigInt(receiver.balance) + toBigInt(hold.amount));
      }
    }
  }
  return ACK_BODY();
}

/**
 * Processes a valid, new event of a type other than SESSION_START / RULES_UPDATE
 * (those need async compilation and are handled by the route/sequencer layer).
 * The event is recorded in history AFTER its response is computed.
 */
function processEvent(session, event) {
  let body;
  if (MONEY_EVENT_TYPES.has(event.type)) {
    body = processMoneyEvent(session, event);
  } else if (event.type === 'ANALYST_VERDICT') {
    body = processAnalystVerdict(session, event);
  } else {
    body = ACK_BODY();
  }
  recordEvent(session, event);
  return body;
}

module.exports = {
  ACK_BODY,
  recordEvent,
  processMoneyEvent,
  processAnalystVerdict,
  processEvent,
};

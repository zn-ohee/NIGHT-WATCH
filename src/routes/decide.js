'use strict';

const express = require('express');
const {
  validateEventSchema,
  validateSessionAndAccounts,
} = require('../validation/validator');
const { sessionStore } = require('../session/sessionStore');
const { submit } = require('../session/sequencer');
const { compileRuleset } = require('../compiler/ruleCompiler');
const { ACK_BODY, processEvent, recordEvent } = require('../engine/pipeline');

const BIGINT_TOKEN_PREFIX = '__NW_BIGINT__';
const BIGINT_TOKEN_RE = /"__NW_BIGINT__(-?\d+)"/g;

function stringifyJsonWithBigInt(obj) {
  const json = JSON.stringify(obj, (_key, val) =>
    typeof val === 'bigint' ? `${BIGINT_TOKEN_PREFIX}${val.toString()}` : val
  );
  return json.replace(BIGINT_TOKEN_RE, '$1');
}

const router = express.Router();

/**
 * Processes one event at its turn in the night (called by the sequencer, strictly in seq order).
 * SESSION_START / RULES_UPDATE compile the ruleset (the ONLY place rule text is read;
 * event payloads and memos are never sent to any LLM — Trap #1).
 */
async function handleInOrder(session, event) {
  if (event.type === 'SESSION_START' || event.type === 'RULES_UPDATE') {
    const raw = event.type === 'SESSION_START' ? event.config.rules : event.rules;
    const compiled = await compileRuleset(raw);
    recordEvent(session, event);
    if (!compiled.ok) {
      // Rule Language §1.8: takes its turn; failed START -> default only; failed UPDATE -> previous ruleset stays.
      return { status: 422, body: { error: 'COMPILATION_FAILED' } };
    }
    session.liveRuleset = compiled.compiledRuleset;
    return { status: 200, body: ACK_BODY() };
  }
  return { status: 200, body: processEvent(session, event) };
}

router.post('/', async (req, res) => {
  const rawBody = req.body;

  if (typeof rawBody !== 'string' || rawBody.length === 0) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch (_err) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }

  const schemaCheck = validateEventSchema(event);
  if (!schemaCheck.ok) {
    return res.status(schemaCheck.status).json({ error: schemaCheck.error });
  }

  let session = sessionStore.get(event.session_id);
  const sessionCheck = validateSessionAndAccounts(event, session);
  if (!sessionCheck.ok) {
    return res.status(sessionCheck.status).json({ error: sessionCheck.error });
  }

  if (event.type === 'SESSION_START' && !session) {
    // The night exists from now on with its config and accounts (and the default until rules compile).
    session = sessionStore.create(event.session_id, event.config);
  }

  try {
    const result = await submit(session, event, handleInOrder);
    return res.status(result.status).type('application/json').send(stringifyJsonWithBigInt(result.body));
  } catch (_err) {
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

module.exports = router;

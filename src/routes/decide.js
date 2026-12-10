'use strict';

const express = require('express');
const {
  validateEventSchema,
  validateSessionAndAccounts,
} = require('../validation/validator');
const { sessionStore } = require('../session/sessionStore');
const { MONEY_EVENT_TYPES } = require('../constants/keywords');

const router = express.Router();

const ACK_BODY = {
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
};

/**
 * POST /decide
 * Step 2: Enforces complete 400 validation (MALFORMED_JSON, MISSING_FIELD,
 * UNKNOWN_TYPE, INVALID_FIELD, UNKNOWN_SESSION, UNKNOWN_ACCOUNT) while ignoring
 * unknown extra JSON fields (Trap #5).
 */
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

  const existingSession = sessionStore.get(event.session_id);
  const sessionCheck = validateSessionAndAccounts(event, existingSession);
  if (!sessionCheck.ok) {
    return res.status(sessionCheck.status).json({ error: sessionCheck.error });
  }

  // Register session on SESSION_START so UNKNOWN_SESSION and UNKNOWN_ACCOUNT
  // can be verified live via HTTP / Postman in Step 2.
  if (event.type === 'SESSION_START' && !existingSession) {
    sessionStore.create(event.session_id, event.config);
    return res.status(200).json(ACK_BODY);
  }

  if (!MONEY_EVENT_TYPES.has(event.type)) {
    return res.status(200).json(ACK_BODY);
  }

  // Full money decision pipeline & rule engine wired in Steps 3-7
  return res.status(200).json({
    decision: 'APPROVE',
    reason_codes: ['NONE'],
    matched_rules: [],
    actions: [],
    balance_after: existingSession.accounts.get(event.account_id).balance,
    facts: {},
    explanation: 'Validation passed (pipeline pending Steps 3-6).',
  });
});

module.exports = router;

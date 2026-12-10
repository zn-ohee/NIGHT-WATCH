'use strict';

const express = require('express');
const {
  validateEventSchema,
  validateSessionAndAccounts,
} = require('../validation/validator');
const { sessionStore } = require('../session/sessionStore');
const { compileRuleset } = require('../compiler/ruleCompiler');
const { ACK_BODY, processEvent, recordEvent } = require('../engine/pipeline');

const router = express.Router();

const COMPILATION_FAILED = { error: 'COMPILATION_FAILED' };

/**
 * POST /decide
 * Step 6 wiring: validation (Step 2) -> compile (Step 5) -> pipeline (Steps 3, 4, 6).
 * Arrival-order processing only; the sequencer, idempotency and concurrency lock arrive in Step 7.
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

  try {
    if (event.type === 'SESSION_START') {
      if (existingSession) {
        // Duplicate / mismatch handling is Step 7.
        return res.status(200).json(ACK_BODY());
      }
      const compiled = await compileRuleset(event.config.rules);
      const session = sessionStore.create(
        event.session_id,
        event.config,
        compiled.ok ? compiled.compiledRuleset : null
      );
      recordEvent(session, event);
      if (!compiled.ok) {
        return res.status(422).json(COMPILATION_FAILED);
      }
      return res.status(200).json(ACK_BODY());
    }

    if (event.type === 'RULES_UPDATE') {
      const compiled = await compileRuleset(event.rules);
      recordEvent(existingSession, event);
      if (!compiled.ok) {
        // The previous ruleset stays in force.
        return res.status(422).json(COMPILATION_FAILED);
      }
      existingSession.liveRuleset = compiled.compiledRuleset;
      return res.status(200).json(ACK_BODY());
    }

    return res.status(200).json(processEvent(existingSession, event));
  } catch (_err) {
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  }
});

module.exports = router;

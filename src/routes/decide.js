'use strict';

const express = require('express');

const router = express.Router();

/**
 * POST /decide
 * Spec §5, §7, §8: Receive one event as JSON and return one response as JSON.
 * Full validation, ordering, compilation, and pipeline wired in subsequent steps.
 */
router.post('/', async (req, res) => {
  const rawBody = req.body;

  if (typeof rawBody !== 'string' || rawBody.length === 0) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (_err) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return res.status(400).json({ error: 'MALFORMED_JSON' });
  }

  // Step 2+ will connect full validation, sequencer, compiler, and decision pipeline here.
  return res.status(501).json({ error: 'NOT_IMPLEMENTED_YET' });
});

module.exports = router;

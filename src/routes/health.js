'use strict';

const express = require('express');

const router = express.Router();

/**
 * GET /health
 * Spec §5: Return {"status":"ok"} with HTTP 200.
 */
router.get('/', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

module.exports = router;

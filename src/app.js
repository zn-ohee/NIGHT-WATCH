'use strict';

const express = require('express');
const healthRouter = require('./routes/health');
const decideRouter = require('./routes/decide');

function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // Parse raw request body as text regardless of Content-Type so we can
  // deterministically return 400 {"error":"MALFORMED_JSON"} on any invalid/non-object JSON.
  app.use(
    express.text({
      type: () => true,
      limit: '10mb',
    })
  );

  app.use('/health', healthRouter);
  app.use('/decide', decideRouter);

  // Catch-all JSON error handler (never emit HTML responses)
  app.use((err, _req, res, _next) => {
    if (err) {
      return res.status(400).json({ error: 'MALFORMED_JSON' });
    }
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  });

  return app;
}

module.exports = { createApp };

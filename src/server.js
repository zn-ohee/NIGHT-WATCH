'use strict';

const config = require('./config/env');
const { createApp } = require('./app');

const app = createApp();

const server = app.listen(config.port, '0.0.0.0', () => {
  console.log(`[Night Watch] Server listening on http://0.0.0.0:${config.port}`);
});

server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

module.exports = server;

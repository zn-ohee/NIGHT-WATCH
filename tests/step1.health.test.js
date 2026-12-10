'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');

describe('Step 1: Server & GET /health verification', () => {
  let server;
  let baseUrl;

  before(async () => {
    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('GET /health returns HTTP 200 with exact {"status":"ok"} JSON', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/json/i);
    const body = await res.json();
    assert.deepEqual(body, { status: 'ok' });
  });

  it('POST /decide returns 400 MALFORMED_JSON for invalid JSON syntax', async () => {
    const res = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'MALFORMED_JSON' });
  });

  it('POST /decide returns 400 MALFORMED_JSON for non-object JSON bodies (array, null, primitive, empty)', async () => {
    for (const raw of ['[]', '[1, 2]', 'null', '"hello"', '123', 'true', '']) {
      const res = await fetch(`${baseUrl}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: raw,
      });
      assert.equal(res.status, 400, `Expected 400 for body: ${raw}`);
      assert.deepEqual(await res.json(), { error: 'MALFORMED_JSON' });
    }
  });
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { listenWithPortFallback } = require('../lib/listenWithPortFallback');

const listenOnEphemeralPort = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, () => resolve(server.address().port));
});

const close = server => new Promise((resolve, reject) => {
  server.close(error => error ? reject(error) : resolve());
});

test('uses the next port when the preferred port is occupied', async () => {
  const occupiedServer = http.createServer();
  const fallbackServer = http.createServer();
  const occupiedPort = await listenOnEphemeralPort(occupiedServer);
  try {
    assert.ok(occupiedPort < 65535);
    const selectedPort = await listenWithPortFallback(fallbackServer, occupiedPort, true);
    assert.equal(selectedPort, occupiedPort + 1);
  } finally {
    if (fallbackServer.listening) await close(fallbackServer);
    await close(occupiedServer);
  }
});

test('does not switch ports when a port is explicitly pinned', async () => {
  const occupiedServer = http.createServer();
  const pinnedServer = http.createServer();
  const occupiedPort = await listenOnEphemeralPort(occupiedServer);
  try {
    await assert.rejects(
      listenWithPortFallback(pinnedServer, occupiedPort, false),
      error => error.code === 'EADDRINUSE'
    );
    assert.equal(pinnedServer.listening, false);
  } finally {
    if (pinnedServer.listening) await close(pinnedServer);
    await close(occupiedServer);
  }
});

test('rejects an invalid starting port', async () => {
  await assert.rejects(
    listenWithPortFallback(http.createServer(), Number.NaN, true),
    RangeError
  );
});

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const stub = (path, exports) => { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; };
let user;
stub('../config/supabase', { supabaseAdmin: {}, supabaseAuth: {} });
stub('../lib/repository', { fetchUserById: async (id) => (user && id === user.id ? user : null), upsertProfileRow: async () => {} });

const app = express();
app.use(express.json());
app.use('/auth', require('../routes/authRoutes'));
let server, base;
test.before(async () => { await new Promise((done) => { server = app.listen(0, done); }); base = `http://127.0.0.1:${server.address().port}/auth`; });
test.after(() => server.close());
test.beforeEach(() => { user = { id: 'u1', name: 'Pat', email: 'pat@example.test', role: 'parent', tokenVersion: 0, isBlocked: false }; });

const session = () => jwt.sign({ id: 'u1', tv: user.tokenVersion }, process.env.JWT_SECRET);
const post = (path, body = {}, token) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const deviceToken = async () => (await (await post('/device-token', {}, session())).json()).deviceToken;

test('a device key signs its owner in with a working session', async () => {
  const response = await post('/device-login', { deviceToken: await deviceToken() });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.id, 'u1');
  assert.equal((await fetch(`${base}/me`, { headers: { Authorization: `Bearer ${body.token}` } })).status, 200);
});

test('a device key needs a session to create, and is not a session itself', async () => {
  assert.equal((await post('/device-token')).status, 401);
  assert.equal((await post('/device-token', {}, await deviceToken())).status, 401);
});

test('a session, a forgery or nothing cannot be used as a device key', async () => {
  const forged = jwt.sign({ sub: 'u1', tv: 0 }, 'other-secret', { audience: 'kidride-device' });
  for (const bad of [session(), forged, undefined, 42]) assert.equal((await post('/device-login', { deviceToken: bad })).status, 401);
});

test('changing the password or logging out everywhere ends the device key', async () => {
  const key = await deviceToken();
  user.tokenVersion = 1;
  const response = await post('/device-login', { deviceToken: key });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'device_expired');
});

test('blocked and deleted accounts cannot use a device key', async () => {
  const key = await deviceToken();
  user.isBlocked = true;
  assert.equal((await post('/device-login', { deviceToken: key })).status, 403);
  user = null;
  assert.equal((await post('/device-login', { deviceToken: key })).status, 401);
});

test('an app can renew its session, but an ended or blocked one cannot', async () => {
  const old = jwt.sign({ id: 'u1', tv: 0 }, process.env.JWT_SECRET, { expiresIn: '1d' });
  const response = await post('/renew', {}, old);
  assert.equal(response.status, 200);
  const { token } = await response.json();
  assert.ok(jwt.decode(token).exp > jwt.decode(old).exp + 28 * 86400);
  assert.equal((await fetch(`${base}/me`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await post('/renew', {}, await deviceToken())).status, 401);
  user.isBlocked = true;
  assert.equal((await post('/renew', {}, old)).status, 403);
  user.isBlocked = false; user.tokenVersion = 1;
  assert.equal((await post('/renew', {}, old)).status, 401);
});

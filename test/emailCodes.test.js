const test = require('node:test');
const assert = require('node:assert/strict');

const stub = (path, exports) => { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; };
let profile, confirmed, accepts, links, passwords, emails;
const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: profile, error: null }) };
stub('../config/supabase', {
  supabaseAdmin: { from: () => chain, auth: { admin: {
    getUserById: async (id) => ({ data: { user: { id, email_confirmed_at: confirmed ? '2026-01-01' : null } }, error: null }),
    generateLink: async (args) => { links.push(args); return { data: { user: { id: 'u1' }, properties: { email_otp: '12345678' } }, error: null }; },
    updateUserById: async (id, change) => { passwords.push(change.password); return { error: null }; }
  } } },
  supabaseAuth: { auth: { verifyOtp: async ({ token, type }) => (token === '12345678' && type === accepts ? { data: { user: { id: 'u1' } }, error: null } : { data: {}, error: { status: 403, code: 'otp_expired' } }) } }
});
const codes = require('../lib/emailCodes');
const realFetch = global.fetch;
test.beforeEach(() => {
  profile = { id: 'u1', email: 'pat@example.test', is_blocked: false }; confirmed = true; accepts = 'email'; links = []; passwords = []; emails = [];
  process.env.RESEND_API_KEY = 'test';
  global.fetch = async (url, options) => { emails.push(JSON.parse(options.body)); return { ok: true }; };
});
test.after(() => { global.fetch = realFetch; });

test('a sign-in code is emailed to a known address', async () => {
  await codes.requestCode('pat@example.test');
  assert.deepEqual(emails[0].to, ['pat@example.test']);
  assert.match(emails[0].text, /12345678/);
});

test('unknown and blocked addresses get no email and create no account', async () => {
  profile = null;
  await codes.requestCode('nobody@example.test');
  profile = { id: 'u1', is_blocked: true };
  await codes.requestCode('pat@example.test');
  assert.equal(links.length + emails.length, 0);
});

test('confirming a new account replaces whatever password was set before', async () => {
  confirmed = false; accepts = 'signup';
  assert.ok(await codes.redeemCode('pat@example.test', '1234 5678', 'my-own-password'));
  assert.deepEqual(passwords, ['my-own-password']);
  assert.ok(await codes.redeemCode('pat@example.test', '12345678'));
  assert.match(passwords[1], /^[a-f0-9]{64}$/);
});

test('a code never changes the password of an account already confirmed', async () => {
  assert.ok(await codes.redeemCode('pat@example.test', '12345678', 'sneaky-password'));
  assert.equal(passwords.length, 0);
});

test('wrong and malformed codes are refused', async () => {
  confirmed = false;
  assert.equal(await codes.redeemCode('pat@example.test', '00000000', 'x-password'), null);
  assert.equal(await codes.redeemCode('pat@example.test', 'abc'), null);
  assert.equal(passwords.length, 0);
});

test('a failed email is reported, not hidden', async () => {
  global.fetch = async () => ({ ok: false, status: 403, text: async () => 'domain not verified' });
  await assert.rejects(codes.sendCode('pat@example.test', '1', 'confirm'), (error) => error.status === 503);
});

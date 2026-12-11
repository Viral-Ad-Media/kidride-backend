const crypto = require('node:crypto');

// Minimal Stripe REST client (no SDK): form-encoded requests, idempotency keys,
// and webhook signature checks. Used by lib/payments.js; Stripe Identity keeps
// its own copy in lib/identityProvider.js.

const API = 'https://api.stripe.com/v1';

/**
 * What kind of Stripe secret key is set: { mode: 'test' | 'live', restricted } or null when
 * none is set or it is not a secret key. A restricted key (rk_...) is the recommended one:
 * it can only do what KidRide needs (see REQUIRED_PERMISSIONS); a full key (sk_...) also works.
 */
const keyInfo = (key = process.env.STRIPE_SECRET_KEY) => {
  const match = /^(sk|rk)_(test|live)_\S+$/.exec(String(key || '').trim());
  return match ? { mode: match[2], restricted: match[1] === 'rk' } : null;
};

/**
 * Everything the backend asks Stripe to do, by restricted-key permission. Each needs Write
 * (Write includes Read). scripts/checkStripeKey.js tries a harmless read of each one.
 */
const REQUIRED_PERMISSIONS = Object.freeze([
  { name: 'Customers', why: 'one Stripe customer per parent, to keep their card', probe: '/customers?limit=1' },
  { name: 'SetupIntents', why: 'saving a parent\'s card', probe: '/setup_intents?limit=1' },
  { name: 'PaymentMethods', why: 'replacing or removing a saved card', probe: null },
  { name: 'PaymentIntents', why: 'holding the fare when a driver accepts, charging it at drop-off', probe: '/payment_intents?limit=1' },
  { name: 'Refunds', why: 'refunding a ride', probe: '/refunds?limit=1' },
  { name: 'Transfers', why: 'sending the driver\'s share (and taking it back on a refund)', probe: '/transfers?limit=1' },
  { name: 'Connect: Accounts, Account Links, Login Links', why: 'driver payout sign-up and payout dashboard', probe: '/accounts?limit=1' },
  { name: 'Identity: Verification Sessions', why: 'driving licence and selfie check', probe: '/identity/verification_sessions?limit=1' }
]);

/** Stripe's message for a restricted key that lacks a permission names the permission; keep it and say so. */
const missingPermission = (data, status) => status === 403 && /permission/i.test(data?.error?.message || '');

const encode = (values, prefix = '', out = new URLSearchParams()) => {
  for (const [key, value] of Object.entries(values)) {
    const name = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) value.forEach((item, index) => (item && typeof item === 'object' ? encode(item, `${name}[${index}]`, out) : out.append(`${name}[]`, String(item))));
    else if (value && typeof value === 'object') encode(value, name, out);
    else if (value !== undefined && value !== null) out.append(name, String(value));
  }
  return out;
};

/** Stripe error with the fields the payment flow needs: code, declineCode, paymentIntent. */
const stripeError = (data, status) => Object.assign(new Error(data?.error?.message || `Payment provider error ${status}`), {
  status: status >= 500 ? 502 : status,
  provider: true,
  code: data?.error?.code || null,
  declineCode: data?.error?.decline_code || null,
  paymentIntent: data?.error?.payment_intent || null
});

const request = async (method, path, body, { idempotencyKey, timeout = 20000 } = {}) => {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      // Pinned so a change to the account's default API version cannot change these responses.
      'Stripe-Version': '2024-06-20',
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
    },
    body: body ? encode(body) : undefined,
    signal: AbortSignal.timeout(timeout)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (missingPermission(data, response.status)) {
      console.error(`[stripe] The Stripe key lacks a permission for ${method} ${path.split('?')[0]}: ${data.error.message}`);
      // Parents and drivers see a plain message; the permission name stays in the server log.
      throw Object.assign(stripeError(data, 502), { message: 'Payments are not available right now. Please try again later.', missingPermission: true });
    }
    throw stripeError(data, response.status);
  }
  return data;
};

const post = (path, body = {}, options) => request('POST', path, body, options);
const get = (path, options) => request('GET', path, null, options);

/** Verifies a Stripe-Signature header against any of the given secrets; returns the parsed event. */
const verifyEvent = (rawBody, signature, secrets, now = Date.now()) => {
  const usable = secrets.filter(Boolean);
  if (!usable.length) throw Object.assign(new Error('Webhook secret not set'), { status: 503 });
  const header = String(signature || '');
  const timestamp = Number((header.split(',').find((part) => part.startsWith('t=')) || '').slice(2));
  const signatures = header.split(',').filter((part) => part.startsWith('v1=')).map((part) => part.slice(3));
  if (!timestamp || !signatures.length || Math.abs(now / 1000 - timestamp) > 300) throw Object.assign(new Error('Bad signature'), { status: 400 });
  const ok = usable.some((secret) => {
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
    return signatures.some((sig) => sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)));
  });
  if (!ok) throw Object.assign(new Error('Bad signature'), { status: 400 });
  return JSON.parse(rawBody);
};

// Currencies Stripe counts in whole units (no cents). Three-decimal currencies are rare and not supported.
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const toMinor = (amount, currency) => Math.round(Number(amount) * (ZERO_DECIMAL.has(String(currency).toUpperCase()) ? 1 : 100));
const fromMinor = (minor, currency) => Number(minor) / (ZERO_DECIMAL.has(String(currency).toUpperCase()) ? 1 : 100);

module.exports = { post, get, verifyEvent, toMinor, fromMinor, encode, keyInfo, missingPermission, REQUIRED_PERMISSIONS };

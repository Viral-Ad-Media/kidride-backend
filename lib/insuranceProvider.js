const crypto = require('node:crypto');

// Insurance verification with MeasureOne (docs.measureone.com, API v3). The driver
// signs in to their insurer through MeasureOne's hosted page; MeasureOne reads the
// policy straight from the insurer and reports it to our webhook.
//
// Switched on by MEASUREONE_CLIENT_ID + MEASUREONE_SECRET (from MeasureOne sales).
// MEASUREONE_ENV=staging uses https://api-stg.measureone.com (their test system);
// anything else uses production. MEASUREONE_WEBHOOK_TOKEN is a random secret we pick:
// MeasureOne sends it back in a header on every webhook so we know the call is theirs.
// Without the keys, isReady() is false and insurance is not part of the automatic approval.
//
// NOTE: written from MeasureOne's public API docs; not yet run against their system
// (no keys on 2026-12-18). Test it on staging before relying on it.

const VERSION = '20210117';
const base = () => (process.env.MEASUREONE_ENV === 'staging' ? 'https://api-stg.measureone.com' : 'https://api.measureone.com');
const isReady = () => Boolean(process.env.MEASUREONE_CLIENT_ID?.trim() && process.env.MEASUREONE_SECRET?.trim());
const fail = (message, status = 502) => Object.assign(new Error(message), { status });

let token = null;
const accessToken = async () => {
  if (token && token.expiresAt - 60000 > Date.now()) return token.value;
  const basic = Buffer.from(`${process.env.MEASUREONE_CLIENT_ID.trim()}:${process.env.MEASUREONE_SECRET.trim()}`).toString('base64');
  const response = await fetch(`${base()}/v3/auth/generate_access_token`, {
    method: 'POST', headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw fail(`Insurance check provider sign-in failed (${response.status})`);
  token = { value: data.access_token, expiresAt: Number(data.expires_at) || Date.now() + (Number(data.expires_in) || 600) * 1000 };
  return token.value;
};

const call = async (path, body) => {
  const response = await fetch(`${base()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, version_number: VERSION, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw fail(data?.message || data?.error?.message || `Insurance check provider error ${response.status}`);
  return data;
};

const webhookUrl = () => `${(process.env.PUBLIC_API_URL || 'https://kidride-backend.vercel.app').replace(/\/+$/, '')}/api/webhooks/measureone`;

/**
 * Creates the MeasureOne individual (once) and an AUTO_INSURANCE_DETAILS data request,
 * and returns a hosted invitation link for the driver. existing: the saved
 * insurance_verification, so a retry reuses the individual.
 */
const start = async ({ driverId, name, email }, existing = {}) => {
  if (!isReady()) throw fail('Insurance checks are not switched on yet', 409);
  const [firstName, ...rest] = String(name || '').trim().split(/\s+/);
  const individualId = existing?.individualId || (await call('/v3/individuals/new', {
    external_id: driverId, first_name: firstName || undefined, last_name: rest.join(' ') || undefined, email: email || undefined
  })).id;
  const request = await call('/v3/datarequests/new', {
    individual_id: individualId,
    type: 'AUTO_INSURANCE_DETAILS',
    requester_name: 'KidRide',
    countries: ['US'],
    delivery_details: ['datarequest.report_available', 'datarequest.report_error', 'datarequest.no_items'].map((event_type) => ({
      event_type, url: webhookUrl(), headers: { 'X-KidRide-Token': process.env.MEASUREONE_WEBHOOK_TOKEN || '' }
    }))
  });
  const link = await call('/v3/datarequests/generate_invitation_link', { id: request.id });
  return { individualId, dataRequestId: request.id, url: link.uri || link.url };
};

/** Webhook body from MeasureOne, after checking our token header. Returns { dataRequestId, event }. */
const parseWebhook = (body, headerToken) => {
  const expected = process.env.MEASUREONE_WEBHOOK_TOKEN || '';
  const given = String(headerToken || '');
  if (!expected || given.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))) throw fail('Bad webhook token', 400);
  return { dataRequestId: body?.datarequest_id || null, event: body?.event || null };
};

/** The insurance details MeasureOne collected for a data request (processing_status COMPLETED or ACQUIRING). */
const fetchDetails = (dataRequestId) => call('/v3/services/get_insurance_details', { datarequest_id: dataRequestId });

const words = (value) => String(value || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((word) => word.length > 1);
/** First and last name of the driver both appear in one policy holder's name. */
const nameMatches = (driverName, holders = []) => {
  const wanted = words(driverName);
  if (wanted.length < 2) return false;
  const [first, last] = [wanted[0], wanted[wanted.length - 1]];
  return holders.some((holder) => {
    const have = new Set(words([holder.name, holder.first_name, holder.middle_name, holder.last_name].filter(Boolean).join(' ')));
    return have.has(first) && have.has(last);
  });
};

/**
 * Judges MeasureOne's report: an ACTIVE auto policy, covering today, with the driver named as a
 * policy holder. Returns { ok, waiting, reason, summary }.
 */
const evaluate = (details, driverName, today = new Date()) => {
  if (!details || details.processing_status !== 'COMPLETED') return { ok: false, waiting: true, reason: 'Insurer details still being collected' };
  const policies = (details.insurance_details || []).filter((policy) => (policy.policy_types || []).includes('AUTO'));
  if (!policies.length) return { ok: false, waiting: false, reason: 'No auto insurance policy found' };
  const day = today.toISOString().slice(0, 10);
  const current = policies.filter((policy) => policy.status === 'ACTIVE' && (!policy.coverage_period?.end_date || policy.coverage_period.end_date >= day));
  const summary = policies.map((policy) => ({
    carrier: policy.insurance_provider?.name || policy.datasource?.name || null,
    status: policy.status || null,
    endsOn: policy.coverage_period?.end_date || null,
    holders: (policy.policy_holders || []).map((holder) => holder.name || [holder.first_name, holder.last_name].filter(Boolean).join(' '))
  }));
  if (!current.length) return { ok: false, waiting: false, reason: 'No active auto policy covering today', summary };
  if (!current.some((policy) => nameMatches(driverName, policy.policy_holders))) return { ok: false, waiting: false, reason: 'Driver is not named on the active policy', summary };
  return { ok: true, waiting: false, reason: 'Active auto policy in the driver\'s name', summary };
};

module.exports = { isReady, start, parseWebhook, fetchDetails, evaluate, nameMatches };

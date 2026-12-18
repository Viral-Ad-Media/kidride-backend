const test = require('node:test');
const assert = require('node:assert/strict');
const insurance = require('../lib/insuranceProvider');
const { normalizeSafety } = require('../lib/safety');

const policy = (overrides = {}) => ({
  status: 'ACTIVE',
  policy_types: ['AUTO'],
  coverage_period: { start_date: '2026-06-01', end_date: '2027-06-01' },
  insurance_provider: { name: 'Example Mutual' },
  policy_holders: [{ name: 'Dana Q Rivera' }],
  ...overrides
});
const report = (policies, processing = 'COMPLETED') => ({ processing_status: processing, insurance_details: policies });
const today = new Date('2026-12-18T12:00:00Z');

test('an active auto policy in the driver\'s name passes', () => {
  const result = insurance.evaluate(report([policy()]), 'Dana Rivera', today);
  assert.equal(result.ok, true);
  assert.equal(result.summary[0].carrier, 'Example Mutual');
});

test('still collecting means waiting, not failed', () => {
  const result = insurance.evaluate(report([], 'ACQUIRING'), 'Dana Rivera', today);
  assert.equal(result.ok, false);
  assert.equal(result.waiting, true);
});

test('expired, cancelled, wrong type or wrong name fail', () => {
  assert.match(insurance.evaluate(report([policy({ coverage_period: { end_date: '2026-12-01' } })]), 'Dana Rivera', today).reason, /No active/);
  assert.match(insurance.evaluate(report([policy({ status: 'CANCELLED' })]), 'Dana Rivera', today).reason, /No active/);
  assert.match(insurance.evaluate(report([policy({ policy_types: ['HOME'] })]), 'Dana Rivera', today).reason, /No auto/);
  assert.match(insurance.evaluate(report([policy()]), 'Sam Okafor', today).reason, /not named/);
});

test('name match needs first and last name, ignoring case and accents', () => {
  assert.equal(insurance.nameMatches('José Álvarez', [{ first_name: 'JOSE', last_name: 'ALVAREZ' }]), true);
  assert.equal(insurance.nameMatches('Dana Rivera', [{ name: 'Dana Smith' }]), false);
  assert.equal(insurance.nameMatches('Dana', [{ name: 'Dana Rivera' }]), false);
});

test('webhook token must match exactly', () => {
  process.env.MEASUREONE_WEBHOOK_TOKEN = 'secret-token-123';
  assert.deepEqual(insurance.parseWebhook({ datarequest_id: 'dr_1', event: 'datarequest.report_available' }, 'secret-token-123'), { dataRequestId: 'dr_1', event: 'datarequest.report_available' });
  assert.throws(() => insurance.parseWebhook({}, 'wrong'), /Bad webhook token/);
  delete process.env.MEASUREONE_WEBHOOK_TOKEN;
  assert.throws(() => insurance.parseWebhook({}, ''), /Bad webhook token/);
});

test('insurance is off without MeasureOne keys', () => {
  delete process.env.MEASUREONE_CLIENT_ID;
  assert.equal(insurance.isReady(), false);
});

test('automatic approval switch defaults on and can be turned off', () => {
  assert.equal(normalizeSafety({}).autoApproveDrivers, true);
  assert.equal(normalizeSafety({ autoApproveDrivers: false }).autoApproveDrivers, false);
});

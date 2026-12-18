const { supabaseAdmin } = require('../config/supabase');
const insurance = require('./insuranceProvider');
const autoApproval = require('./autoApproval');

// The driver's MeasureOne insurance link, kept in driver_applications.insurance_verification:
// { status: pending | verified | failed, individualId, dataRequestId, startedAt, checkedAt, reason, summary }.

const load = async (driverId) => {
  const { data, error } = await supabaseAdmin.from('driver_applications').select('insurance_verification').eq('driver_id', driverId).maybeSingle();
  if (error) throw error;
  if (!data) throw Object.assign(new Error('Send your driver application first'), { status: 409 });
  return data.insurance_verification || {};
};
const save = async (driverId, value) => {
  const { error } = await supabaseAdmin.from('driver_applications').update({ insurance_verification: value }).eq('driver_id', driverId);
  if (error) throw error;
};

/** Starts (or restarts) the insurance link for a driver; returns the MeasureOne page to open. */
const start = async (user) => {
  const existing = await load(user.id);
  if (existing.status === 'verified') throw Object.assign(new Error('Your insurance is already confirmed'), { status: 409 });
  const link = await insurance.start({ driverId: user.id, name: user.name, email: user.email }, existing);
  await save(user.id, { status: 'pending', individualId: link.individualId, dataRequestId: link.dataRequestId, startedAt: new Date().toISOString() });
  return { url: link.url };
};

/** Fetches MeasureOne's report for a data request, judges it, saves it and re-runs the automatic approval. */
const refresh = async (dataRequestId) => {
  const { data: row, error } = await supabaseAdmin.from('driver_applications').select('driver_id, insurance_verification')
    .eq('insurance_verification->>dataRequestId', dataRequestId).maybeSingle();
  if (error) throw error;
  if (!row) return null;
  const { data: profile } = await supabaseAdmin.from('profiles').select('name').eq('id', row.driver_id).single();
  const result = insurance.evaluate(await insurance.fetchDetails(dataRequestId), profile?.name);
  if (!result.waiting) {
    await save(row.driver_id, {
      ...row.insurance_verification,
      status: result.ok ? 'verified' : 'failed',
      reason: result.reason,
      summary: result.summary || null,
      checkedAt: new Date().toISOString()
    });
  }
  await autoApproval.runSafely(row.driver_id);
  return row.driver_id;
};

/** MeasureOne webhook: report ready, report error or nothing found. */
const handleWebhook = async (body, token) => {
  const { dataRequestId, event } = insurance.parseWebhook(body, token);
  if (!dataRequestId) return;
  if (event === 'datarequest.report_error' || event === 'datarequest.no_items') {
    const { data: row } = await supabaseAdmin.from('driver_applications').select('driver_id, insurance_verification')
      .eq('insurance_verification->>dataRequestId', dataRequestId).maybeSingle();
    if (!row) return;
    await save(row.driver_id, { ...row.insurance_verification, status: 'failed', reason: event === 'datarequest.no_items' ? 'No insurance policy was found at the insurer' : 'The insurer\'s details could not be read', checkedAt: new Date().toISOString() });
    await autoApproval.runSafely(row.driver_id);
    return;
  }
  await refresh(dataRequestId);
};

module.exports = { start, refresh, handleWebhook };

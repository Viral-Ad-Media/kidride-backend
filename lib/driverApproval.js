const { supabaseAdmin } = require('../config/supabase');
const { fetchUserById } = require('./repository');
const { validateDocuments, kindsIn } = require('./verification');
const identityProvider = require('./identityProvider');
const driverChecks = require('./driverChecks');

// Approving a driver application: shared by the admin site's Approve button and the
// automatic approval (lib/autoApproval.js), so both apply exactly the same rules.

const fail = (status, message) => Object.assign(new Error(message), { status });

const currentReviews = (documents = {}, reviews = {}) => Object.fromEntries(Object.entries(reviews || {})
  .filter(([kind, review]) => review && documents[kind] && review.path === documents[kind]));

/**
 * Approves the submission the reviewer looked at (submittedAt). Throws { status, message }
 * when the application is not pending, documents are missing or marked "upload again",
 * the ID check has not passed, or the driver sent a newer submission meanwhile.
 */
const approveApplication = async (driverId, submittedAt) => {
  const user = await fetchUserById(driverId);
  if (!user || user.role !== 'driver' || user.driverApplicationStatus !== 'pending') throw fail(409, 'Pending driver application required');
  const { data, error } = await supabaseAdmin.from('driver_applications').select('*').eq('driver_id', user.id).single();
  if (error || !await validateDocuments(user.id, data?.documents, kindsIn(data?.documents))) throw fail(400, 'Application documents missing');
  const reviews = currentReviews(data.documents, data.document_reviews);
  if (Object.values(reviews).some((review) => review.status === 'reupload')) throw fail(409, 'Some documents are marked "upload again". Clear them or send the application back.');
  if (typeof submittedAt !== 'string') throw fail(400, 'Review the current documents and include submittedAt');
  if (identityProvider.isReady() && (await driverChecks.identityState(user.id)).status !== 'verified') throw fail(409, 'This driver has not passed ID verification yet');
  const { data: updated, error: updateError } = await supabaseAdmin.rpc('review_driver_application', {
    applicant_id: user.id, reviewed_submission: submittedAt, review_status: 'approved'
  });
  if (updateError) throw updateError;
  if (!updated) throw fail(409, 'Application changed; refresh first');
  await supabaseAdmin.from('driver_applications').update({ reviewed_at: new Date().toISOString(), review_note: null }).eq('driver_id', user.id);
  // Applicants from before onboarding checks existed still get their ID and first face check.
  try { await driverChecks.ensureOnboarding(user.id); } catch (checkError) { console.error('Onboarding checks not created on approval', checkError); }
  return user;
};

module.exports = { approveApplication, currentReviews };

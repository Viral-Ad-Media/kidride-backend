const { supabaseAdmin } = require('../config/supabase');
const { BUCKET, REQUIRED_DOCUMENTS, validateDocuments } = require('./verification');
const identityProvider = require('./identityProvider');
const faceMatch = require('./faceMatch');
const plateReader = require('./plateReader');
const background = require('./backgroundCheck');
const photoCheck = require('./photoCheck');
const insurance = require('./insuranceProvider');
const { platesMatch } = require('./reverification');
const { approveApplication, currentReviews } = require('./driverApproval');
const { loadSafety } = require('./safetySettings');
const { normalizeSafety, DEFAULT_SAFETY } = require('./safety');

// Automatic approval of new driver applications. Each check below gives one of:
//   passed       fine
//   waiting      the driver still has a step to do (ID check, insurance link, background check)
//   failed       something does not match: an admin decides (never rejected automatically)
//   needs_admin  could not be checked automatically (service off or unavailable)
//   on_hold      switched off until KidRide has that service (insurance, background check)
// When every check is passed or on hold, the application is approved exactly as the admin's
// Approve button would (lib/driverApproval.js). The result is saved in
// driver_applications.auto_review for the admin page and the driver's in-review screen.
//
// Runs when a driver submits, when the ID check, insurance or background check reports back,
// when the driver taps "Check status", from the daily job, and from the admin's "Run checks".

const LABELS = {
  documents: 'All documents uploaded',
  photos: 'Photos show the right things (AWS)',
  identity: 'ID and selfie check (Stripe)',
  face: 'Face photo matches the licence (AWS)',
  plate: 'Plate photo matches the form (Plate Recognizer)',
  vin: 'VIN matches the car on the form',
  insurance: 'Insurance active and in the driver\'s name (MeasureOne)',
  background: 'Background check clear (Checkr)'
};

const step = (key, status, note, extra = {}) => ({ key, label: LABELS[key], status, note, ...extra });
const settingsNow = async () => { try { return await loadSafety(); } catch { return normalizeSafety(DEFAULT_SAFETY); } };
const download = async (path) => {
  const { data, error } = await supabaseAdmin.storage.from(BUCKET).download(path);
  if (error) throw error;
  return data;
};
const bytes = async (path) => Buffer.from(await (await download(path)).arrayBuffer());

// Face and plate results are kept per photo, so re-running does not pay for the same comparison twice.
const reuse = (previous, key, path) => {
  const old = previous?.steps?.find((s) => s.key === key);
  return old && old.path === path && ['passed', 'failed'].includes(old.status) ? old : null;
};

// Photos are checked when the driver submits (photoResults); later runs reuse that answer, and
// only ask AWS again when it could not be asked the first time.
const checkPhotos = async (documents, previous, photoResults, reviews) => {
  const path = REQUIRED_DOCUMENTS.map((kind) => documents[kind]).join('|');
  const old = previous?.steps?.find((s) => s.key === 'photos');
  if (!photoResults && old && old.path === path && !old.retry) return old;
  // A photo an admin has accepted needs no more checking.
  const accepted = (kind) => reviews[kind]?.status === 'approved';
  const todo = Object.fromEntries(REQUIRED_DOCUMENTS.filter((kind) => !accepted(kind) && !photoResults?.[kind]).map((kind) => [kind, documents[kind]]));
  const results = { ...(photoResults || {}), ...(await photoCheck.checkStored(todo)) };
  const list = (status) => REQUIRED_DOCUMENTS.filter((kind) => results[kind]?.status === status && !accepted(kind));
  const say = (kinds) => kinds.map((kind) => `${kind.replace('_', ' ')} (${results[kind].note})`).join(', ');
  const wrong = list('rejected'), look = [...list('unclear'), ...list('unchecked')];
  if (wrong.length) return step('photos', 'failed', `Wrong photo: ${say(wrong)}`, { path });
  if (look.length) return step('photos', 'needs_admin', `Look at: ${say(look)}`, { path, retry: list('unchecked').some((kind) => !results[kind].note.startsWith('PDF')) });
  return step('photos', 'passed', 'Face, licence, papers and car all found', { path });
};

const checkFace = async (documents, previous, settings) => {
  const path = `${documents.license}|${documents.photo_front}`;
  const cached = reuse(previous, 'face', path);
  if (cached) return cached;
  if (!faceMatch.isReady()) return step('face', 'needs_admin', 'Face matching is not switched on');
  const needed = Math.min(settings.faceMatchThreshold ?? 90, 80); // a licence photo is older and printed
  try {
    const match = await faceMatch.compareFaces(await bytes(documents.license), await bytes(documents.photo_front));
    if (!match.faces) return step('face', 'failed', 'No face found in the front face photo', { path });
    return match.similarity >= needed
      ? step('face', 'passed', `Similarity ${match.similarity}%`, { path })
      : step('face', 'failed', `Similarity ${match.similarity}% (needs ${needed}%)`, { path });
  } catch (error) {
    // Rekognition rejects an image with no face in it as an invalid parameter.
    if (error.name === 'InvalidParameterException') return step('face', 'failed', 'No face found in the licence or front face photo', { path });
    console.warn('Auto approval face match unavailable', error.message);
    return step('face', 'needs_admin', 'Face matching unavailable right now');
  }
};

const checkPlate = async (documents, vehicle, previous) => {
  const path = `${documents.car_plate}|${vehicle.plate || ''}`;
  const cached = reuse(previous, 'plate', path);
  if (cached) return cached;
  if (!plateReader.isReady()) return step('plate', 'needs_admin', 'Plate reading is not switched on');
  try {
    const read = await plateReader.readPlate(await download(documents.car_plate));
    if (!read) return step('plate', 'failed', 'No plate found in the plate photo', { path });
    return platesMatch(read.plate, vehicle.plate)
      ? step('plate', 'passed', `Read ${read.plate}`, { path })
      : step('plate', 'failed', `Read ${read.plate}, form says ${vehicle.plate}`, { path });
  } catch (error) {
    console.warn('Auto approval plate read unavailable', error.message);
    return step('plate', 'needs_admin', error.code === 'quota_used' ? 'Plate reader monthly limit reached' : 'Plate reading unavailable right now');
  }
};

const checkVin = (vehicle) => {
  const check = vehicle.vinCheck;
  if (!vehicle.vin || !check) return step('vin', 'needs_admin', 'No VIN on this application');
  if (check.status === 'matched') return step('vin', 'passed', `${check.decoded?.year || ''} ${check.decoded?.make || ''} ${check.decoded?.model || ''}`.trim() || 'Matched');
  if (check.status === 'mismatch') return step('vin', 'failed', `VIN is for a different car: ${(check.mismatches || []).join(', ')}`);
  return step('vin', 'needs_admin', 'VIN lookup unavailable');
};

const checkIdentity = (profile) => {
  if (!identityProvider.isReady()) return step('identity', 'needs_admin', 'ID check service is not switched on');
  const status = profile.identity_status || 'none';
  if (status === 'verified') return step('identity', 'passed', 'Verified by Stripe');
  if (status === 'processing') return step('identity', 'waiting', 'Stripe is checking the ID');
  if (status === 'requires_input') return step('identity', 'waiting', `The driver needs to try the ID check again${profile.identity_error?.reason ? `: ${profile.identity_error.reason}` : ''}`, { driverAction: 'identity' });
  return step('identity', 'waiting', 'The driver has not done the ID check yet', { driverAction: 'identity' });
};

const checkInsurance = (verification) => {
  if (!insurance.isReady()) return step('insurance', 'on_hold', 'On hold until MeasureOne is set up');
  const status = verification?.status || 'none';
  if (status === 'verified') return step('insurance', 'passed', verification.reason || 'Verified by MeasureOne');
  if (status === 'failed') return step('insurance', 'failed', verification.reason || 'Insurance could not be confirmed');
  if (status === 'pending') return step('insurance', 'waiting', 'Waiting for the insurer\'s details', { driverAction: 'insurance' });
  return step('insurance', 'waiting', 'The driver has not linked their insurance yet', { driverAction: 'insurance' });
};

const checkBackground = (profile) => {
  if (background.mode() !== 'checkr') return step('background', 'on_hold', 'On hold until Checkr is set up');
  if (profile.background_status === 'clear') return step('background', 'passed', 'Clear');
  if (profile.background_status === 'consider') return step('background', 'failed', 'Report says "consider": review it in Checkr');
  return step('background', 'waiting', 'The driver has not finished the Checkr form yet', { driverAction: 'background' });
};

const decide = (steps) => {
  if (steps.some((s) => s.status === 'failed' || s.status === 'needs_admin')) return 'needs_admin';
  if (steps.some((s) => s.status === 'waiting')) return 'waiting';
  return 'ready';
};

const notify = async (rows) => {
  if (!rows.length) return;
  const { error } = await supabaseAdmin.from('notifications').insert(rows.map((row) => ({ kind: 'verification', ...row })));
  if (error) console.warn('Auto approval notification not saved', error.message);
};
const notifyAdmins = async (title, body) => {
  const { data } = await supabaseAdmin.from('profiles').select('id').eq('role', 'admin').eq('is_blocked', false);
  await notify((data || []).map((admin) => ({ user_id: admin.id, title, body })));
};

/**
 * Runs the automatic checks for one driver's pending application, saves the result and, when
 * everything passed and the switch is on, approves it. Returns the saved review, or null when
 * there is no pending application. Never throws for a provider problem: that check says so instead.
 */
const run = async (driverId, { settings = null, dryRun = false, photoResults = null } = {}) => {
  const { data: profile, error } = await supabaseAdmin.from('profiles')
    .select('id, name, role, driver_application_status, vehicle, identity_status, identity_error, background_status')
    .eq('id', driverId).maybeSingle();
  if (error) throw error;
  if (!profile || profile.role !== 'driver' || profile.driver_application_status !== 'pending') return null;
  const { data: application, error: appError } = await supabaseAdmin.from('driver_applications').select('*').eq('driver_id', driverId).maybeSingle();
  if (appError) throw appError;
  if (!application) return null;
  settings ??= await settingsNow();

  const documents = application.documents || {};
  const vehicle = profile.vehicle && typeof profile.vehicle === 'object' ? profile.vehicle : {};
  const previous = application.auto_review?.submittedAt === application.submitted_at ? application.auto_review : null;
  const reviews = currentReviews(documents, application.document_reviews);

  const missing = REQUIRED_DOCUMENTS.filter((kind) => !documents[kind]);
  const reupload = Object.keys(reviews).filter((kind) => reviews[kind].status === 'reupload');
  const docsOk = !missing.length && await validateDocuments(driverId, documents, REQUIRED_DOCUMENTS).catch(() => false);
  const steps = [
    !docsOk ? step('documents', 'needs_admin', missing.length ? `Missing: ${missing.join(', ')}` : 'Some uploads could not be found')
      : reupload.length ? step('documents', 'waiting', `Admin asked for these again: ${reupload.join(', ')}`)
        : step('documents', 'passed', `${REQUIRED_DOCUMENTS.length} of ${REQUIRED_DOCUMENTS.length}`),
    checkIdentity(profile),
    docsOk ? await checkPhotos(documents, previous, photoResults, reviews) : step('photos', 'needs_admin', 'Photos missing'),
    docsOk ? await checkFace(documents, previous, settings) : step('face', 'needs_admin', 'Photos missing'),
    docsOk ? await checkPlate(documents, vehicle, previous) : step('plate', 'needs_admin', 'Plate photo missing'),
    checkVin(vehicle),
    checkInsurance(application.insurance_verification),
    checkBackground(profile)
  ];

  let decision = decide(steps);
  const review = {
    submittedAt: application.submitted_at,
    checkedAt: new Date().toISOString(),
    enabled: settings.autoApproveDrivers,
    decision,
    steps,
    adminNotified: previous?.adminNotified || false
  };

  // dryRun: work out the checks only; approve, notify and save nothing.
  if (dryRun) return review;

  if (decision === 'ready' && settings.autoApproveDrivers) {
    try {
      await approveApplication(driverId, application.submitted_at);
      review.decision = decision = 'approved';
      review.approvedAt = new Date().toISOString();
      await notify([{ user_id: driverId, title: 'You\'re approved', body: 'Your KidRide driver application passed every check. Open the app to finish your first face check and go online.' }]);
    } catch (approveError) {
      // A newer submission or an admin decision got there first; the next run sees the new state.
      console.warn('Automatic approval skipped', approveError.message);
      review.decision = decision = 'needs_admin';
      review.note = approveError.message;
    }
  }

  if (decision === 'needs_admin' && !review.adminNotified) {
    const problems = steps.filter((s) => s.status === 'failed' || s.status === 'needs_admin').map((s) => `${s.label}: ${s.note}`).join('; ');
    await notifyAdmins('Driver application needs a look', `${profile.name || 'A driver'}: ${problems}`.slice(0, 400));
    review.adminNotified = true;
  }
  if (decision === 'ready' && !settings.autoApproveDrivers && !review.adminNotified) {
    await notifyAdmins('Driver application ready to approve', `${profile.name || 'A driver'} passed every automatic check. Automatic approval is off, so approve it on the Applications tab.`);
    review.adminNotified = true;
  }

  const { error: saveError } = await supabaseAdmin.from('driver_applications').update({ auto_review: review })
    .eq('driver_id', driverId).eq('submitted_at', application.submitted_at);
  if (saveError) console.warn('Auto review not saved', saveError.message);
  return review;
};

/** Safe wrapper for routes and webhooks: logs instead of throwing. */
const runSafely = async (driverId, options) => {
  try { return await run(driverId, options); } catch (error) { console.error('Automatic approval failed', error); return null; }
};

/** Daily safety net: every pending application, oldest first (at most 50 a run). */
const runAllPending = async () => {
  const { data, error } = await supabaseAdmin.from('profiles').select('id').eq('role', 'driver').eq('driver_application_status', 'pending').order('updated_at', { ascending: true }).limit(50);
  if (error) throw error;
  const settings = await settingsNow();
  const counts = {};
  for (const { id } of data || []) {
    try {
      const review = await run(id, { settings });
      if (review) counts[review.decision] = (counts[review.decision] || 0) + 1;
    } catch (runError) { console.error('Automatic approval failed for a driver', runError.message); }
  }
  return counts;
};

/** What the driver's in-review screen shows: each check's status and the steps they can do. */
const forDriver = (review) => (review?.steps || []).map(({ key, label, status, driverAction }) => ({ key, label, status, driverAction: status === 'waiting' ? driverAction || null : null }));

module.exports = { run, runSafely, runAllPending, forDriver, decide, LABELS };

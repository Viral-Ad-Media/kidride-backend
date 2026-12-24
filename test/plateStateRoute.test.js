const test = require('node:test');
const assert = require('node:assert/strict');

// The driver application route with everything outside it replaced: nothing here
// reaches the database, storage or any provider.
const stub = (path, exports) => { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; };

const DRIVER = '11111111-1111-4111-8111-111111111111';
const saved = [];
const table = () => {
  const chain = { select: () => chain, update: () => chain, eq: () => chain, maybeSingle: async () => ({ data: null, error: null }), then: (resolve) => resolve({ data: null, error: null }) };
  return chain;
};
stub('../config/supabase', { supabaseAdmin: { from: table, rpc: async (name, args) => { saved.push(args.applicant_vehicle); return { error: null }; } } });
stub('../lib/repository', { fetchUserById: async (id) => ({ id, role: 'driver', vehicle: saved.at(-1) }) });
stub('../lib/verification', {
  BUCKET: 'test', REQUIRED_DOCUMENTS: ['license'], MIME_TYPES: new Set(), validateDocuments: async () => true,
  createUpload: async () => ({}), removeUnusedUploads: async () => {}, isPhotoKind: () => false, kindsIn: () => []
});
const flags = [];
stub('../lib/driverChecks', { flag: async (id, reason) => { flags.push(reason); } });
stub('../lib/autoApproval', { runSafely: async () => {} });
let photos = {};
stub('../lib/photoCheck', { checkStored: async () => photos });
stub('../middleware/authMiddleware', { protect: (req, res, next) => next() });

const router = require('../routes/userRoutes');
const handler = router.stack.find((layer) => layer.route?.path === '/driver-application' && layer.route.methods.post).route.stack.at(-1).handle;

const CAR = { make: 'Honda', model: 'Accord', year: '2003', color: 'Blue', plate: 'abc-1234' };
const send = async (vehicle, user = {}) => {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  saved.length = 0;
  flags.length = 0;
  await handler({ user: { id: DRIVER, role: 'driver', ...user }, body: { documents: { license: 'x' }, phone: '5551234567', licenseExpiresOn: '2099-01-01', insuranceExpiresOn: '2099-01-01', vehicle } }, res);
  return res;
};

test('a driver application saves the plate and its state', async () => {
  const res = await send({ ...CAR, plateState: 'tx' });
  assert.equal(res.statusCode, 200, res.body?.message);
  assert.equal(saved[0].plate, 'ABC1234');
  assert.equal(saved[0].plateState, 'TX');
});

test('a made-up state is refused and nothing is saved', async () => {
  const res = await send({ ...CAR, plateState: 'ZZ' });
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /state/i);
  assert.equal(saved.length, 0);
});

test('app versions that do not send a state can still apply', async () => {
  const res = await send(CAR);
  assert.equal(res.statusCode, 200, res.body?.message);
  assert.equal('plateState' in saved[0], false);
});

test('an approved driver moving the plate to another state shows the car again; adding a first state does not', async () => {
  const approved = (vehicle) => ({ driverApplicationStatus: 'approved', vehicle });
  await send({ ...CAR, plateState: 'CA' }, approved({ ...CAR, plate: 'ABC1234', plateState: 'TX' }));
  assert.ok(flags.includes('details_changed'));
  await send({ ...CAR, plateState: 'CA' }, approved({ ...CAR, plate: 'ABC1234' }));
  assert.equal(flags.includes('details_changed'), false);
});

test('a wrong photo is refused by name and nothing is saved', async () => {
  photos = { license: { status: 'rejected', note: 'Not a licence', message: 'This does not look like a driving licence.' } };
  const res = await send(CAR);
  photos = {};
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'wrong_photo');
  assert.match(res.body.message, /Driving licence: This does not look like/);
  assert.equal(saved.length, 0);
});

test('photos that could not be checked are still accepted', async () => {
  photos = { license: { status: 'unchecked', note: 'Photo checks unavailable' } };
  const res = await send(CAR);
  photos = {};
  assert.equal(res.statusCode, 200, res.body?.message);
});

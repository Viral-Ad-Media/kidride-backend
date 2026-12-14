const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeVin, vinError, checkDigit, decodeVin, differences, checkVehicleVin } = require('../lib/vin');

const GOOD = '1HGCM82633A004352'; // 2003 Honda Accord, NHTSA's own example

const vpic = (row) => async () => ({ ok: true, json: async () => ({ Results: [row] }) });
const ACCORD = { Make: 'HONDA', Model: 'Accord', ModelYear: '2003', BodyClass: 'Coupe', Doors: '2', VehicleType: 'PASSENGER CAR' };

test('VINs: 17 characters, no I, O or Q, and the check digit must add up', () => {
  assert.equal(vinError(GOOD), null);
  assert.equal(vinError(' 1hgcm8-2633a004352 '), null, 'spaces, dashes and lower case are fine');
  assert.match(vinError('1HGCM82633A00435'), /17 letters/);
  assert.match(vinError('1HGCM82633A0O4352'), /I, O or Q/);
  assert.match(vinError('1HGCM82633A00435$'), /only letters and numbers/);
  assert.match(vinError('1HGCM82633A004353'), /does not add up/, 'one wrong character');
  assert.match(vinError(''), /17 letters/);
  assert.equal(normalizeVin(' 1hgcm8-2633a004352 '), GOOD);
  assert.equal(checkDigit(GOOD), '3');
});

test('VIN lookup turns the database answer into make, model, year and body', async () => {
  const decoded = await decodeVin(GOOD, { fetchImpl: vpic(ACCORD) });
  assert.deepEqual(decoded, { make: 'Honda', model: 'Accord', year: '2003', bodyClass: 'Coupe', doors: 2, vehicleType: 'Passenger Car' });
  assert.equal(await decodeVin(GOOD, { fetchImpl: vpic({ Make: '', ModelYear: '' }) }), null, 'no car for that VIN');
  await assert.rejects(decodeVin(GOOD, { fetchImpl: async () => { throw new Error('offline'); } }), { code: 'unavailable' });
  await assert.rejects(decodeVin(GOOD, { fetchImpl: async () => ({ ok: false, status: 500 }) }), { code: 'unavailable' });
});

test('typed car details are compared with the VIN loosely: case, short names and trims are fine', () => {
  const decoded = { make: 'Honda', model: 'Accord', year: '2003' };
  assert.deepEqual(differences(decoded, { make: 'HONDA', model: 'Accord EX', year: '2003' }), []);
  assert.deepEqual(differences({ make: 'Chevrolet', model: 'Suburban', year: '2019' }, { make: 'Chevy', model: 'suburban', year: '2019' }), []);
  assert.deepEqual(differences({ make: 'Mercedes-Benz', model: 'GLE', year: '2021' }, { make: 'Mercedes', model: 'GLE 350', year: '2021' }), []);
  assert.deepEqual(differences(decoded, { make: 'Toyota', model: 'Sienna', year: '2020' }), ['make', 'model', 'year']);
  assert.deepEqual(differences(decoded, { make: 'Honda', model: 'Accord', year: '2004' }), ['year']);
});

test('the stored VIN check says matched, mismatch, unknown or unavailable, never failing the application', async () => {
  const car = { make: 'Honda', model: 'Accord', year: '2003', vin: GOOD };
  assert.equal((await checkVehicleVin(car, { fetchImpl: vpic(ACCORD) })).status, 'matched');
  const other = await checkVehicleVin({ ...car, make: 'Toyota' }, { fetchImpl: vpic(ACCORD) });
  assert.equal(other.status, 'mismatch');
  assert.deepEqual(other.mismatches, ['make']);
  assert.equal(other.decoded.make, 'Honda');
  assert.equal((await checkVehicleVin(car, { fetchImpl: vpic({}) })).status, 'unknown');
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await checkVehicleVin(car, { fetchImpl: async () => { throw new Error('offline'); } })).status, 'unavailable');
  } finally {
    console.warn = warn;
  }
});

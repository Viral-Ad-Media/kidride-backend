const test = require('node:test');
const assert = require('node:assert/strict');
const { checkPhoto } = require('../lib/photoCheck');

const face = (size = 0.5, extra = {}) => ({ Confidence: 99, BoundingBox: { Width: size, Height: size }, ...extra });
const label = (Name, Confidence = 95) => ({ Name, Confidence });
const check = async (kind, { faces = [], labels = [], lines = [] } = {}) => (await checkPhoto(kind, Buffer.from('x'), 'image/jpeg', { faces: async () => faces, labels: async () => labels, lines: async () => lines })).status;

const LICENCE = ['TEXAS', 'DRIVER LICENSE', 'DOB 01/02/1990', 'EXP 01/02/2030', 'CLASS C'];

test('a random picture is refused for every upload', async () => {
  const dog = { labels: [label('Dog'), label('Grass')] };
  for (const kind of ['license', 'insurance', 'registration', 'photo_front', 'photo_left', 'photo_right', 'car_front', 'car_back', 'car_side', 'car_plate']) assert.equal(await check(kind, dog), 'rejected', kind);
});

test('real photos pass', async () => {
  assert.equal(await check('photo_front', { faces: [face()], labels: [label('Person')] }), 'passed');
  assert.equal(await check('license', { faces: [face(0.2)], lines: LICENCE }), 'passed');
  assert.equal(await check('insurance', { lines: ['Auto Insurance Card', 'Policy Number 123', 'VIN 1HG'] }), 'passed');
  assert.equal(await check('registration', { lines: ['VEHICLE REGISTRATION', 'OWNER', 'EXPIRES'] }), 'passed');
  assert.equal(await check('car_side', { labels: [label('Car')] }), 'passed');
  assert.equal(await check('car_plate', { labels: [label('License Plate')], lines: ['ABC-1234'] }), 'passed');
});

test('face photos need one real, uncovered, close face', async () => {
  assert.equal(await check('photo_front', { faces: [face()], labels: [label('Cartoon')] }), 'rejected');
  assert.equal(await check('photo_front', { faces: [face(0.1)] }), 'rejected');
  assert.equal(await check('photo_front', { faces: [face(), face(0.45)] }), 'rejected');
  assert.equal(await check('photo_front', { faces: [face(), face(0.1)] }), 'passed');
  assert.equal(await check('photo_front', { faces: [face(0.5, { Sunglasses: { Value: true, Confidence: 99 } })] }), 'rejected');
});

test('a turned head AWS cannot find goes to an admin, not back to the driver', async () => {
  assert.equal(await check('photo_left', { labels: [label('Person')] }), 'unclear');
  assert.equal(await check('photo_front', { labels: [label('Person')] }), 'rejected');
});

test('a selfie is not a licence, and a page of text is not insurance', async () => {
  assert.equal(await check('license', { faces: [face()] }), 'rejected');
  assert.equal(await check('insurance', { lines: ['Once upon a time', 'there was a fox'] }), 'rejected');
  assert.equal(await check('license', { lines: LICENCE }), 'unclear');
});

test('PDFs and a service that is down go to an admin instead of blocking the driver', async () => {
  assert.equal((await checkPhoto('insurance', Buffer.from('x'), 'application/pdf')).status, 'unchecked');
  const down = async () => { throw Object.assign(new Error('no'), { name: 'AccessDeniedException' }); };
  assert.equal((await checkPhoto('car_front', Buffer.from('x'), 'image/jpeg', { labels: down })).status, 'unchecked');
});

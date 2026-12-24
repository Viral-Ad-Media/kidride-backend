// Is this upload really what it claims to be? AWS Rekognition looks at each photo as it
// arrives: a face photo must show a real face, a licence a face and licence wording, papers
// the right kind of text, and car photos a car. Needs rekognition:DetectFaces, DetectLabels
// and DetectText on the AWS key, about $0.001 a call.
//
// Results:  passed     looks right
//           rejected   clearly something else: refused, with a message for the driver
//           unclear    readable but not certain: accepted, and an admin looks at it
//           unchecked  could not be checked (PDF, service off or down): accepted, an admin looks
const { isReady } = require('./faceMatch');

const result = (status, note, message) => ({ status, note, ...(message ? { message } : {}) });
const passed = (note) => result('passed', note);
const rejected = (note, message) => result('rejected', note, message);
const unclear = (note) => result('unclear', note);
const unchecked = (note) => result('unchecked', note);

const VEHICLES = new Set(['Car', 'Vehicle', 'Truck', 'Pickup Truck', 'Van', 'Minivan', 'Suv', 'SUV', 'Sedan', 'Coupe', 'Jeep', 'Sports Car', 'Bus', 'Minibus', 'Automobile']);
const NOT_REAL = new Set(['Cartoon', 'Anime', 'Manga', 'Comics', 'Doll', 'Statue', 'Mannequin']);
const LICENCE_WORDS = [/licen[cs]e/i, /\bdriv(er|ing)/i, /\b(DOB|birth)\b/i, /\bexp(ires|iry|iration)?\b/i, /\biss(ued)?\b/i, /\bclass\b/i, /\b(sex|hgt|wgt|eyes|hair)\b/i, /\b(DL|DLN|LIC)\b/i, /\b(restr|rest|endorsements?|end)\b/i];
const INSURANCE_WORDS = [/insur/i, /polic(y|ies)/i, /\bcover(age|ed)?\b/i, /\bliability\b/i, /\beffective\b/i, /\bexpir/i, /\bVIN\b/i, /\bvehicle\b/i, /\bNAIC\b/i, /\bagent\b/i, /\bmotor\b/i];
const REGISTRATION_WORDS = [/regist/i, /\btitle\b/i, /\bplate\b/i, /\bVIN\b/i, /\bvehicle\b/i, /\bowner\b/i, /\bcertificate\b/i, /\bexpir/i, /\bmotor\b/i, /\b(DMV|MVD|DMVA)\b/i, /\bmake\b/i];

let client = null;
const send = async (command, bytes, extra = {}) => {
  const sdk = require('@aws-sdk/client-rekognition');
  client ??= new sdk.RekognitionClient({ region: process.env.AWS_REGION });
  return client.send(new sdk[command]({ Image: { Bytes: bytes }, ...extra }));
};
const aws = {
  faces: async (bytes) => (await send('DetectFacesCommand', bytes, { Attributes: ['DEFAULT', 'SUNGLASSES', 'FACE_OCCLUDED'] })).FaceDetails || [],
  labels: async (bytes) => (await send('DetectLabelsCommand', bytes, { MaxLabels: 40, MinConfidence: 60 })).Labels || [],
  lines: async (bytes) => ((await send('DetectTextCommand', bytes)).TextDetections || []).filter((item) => item.Type === 'LINE' && item.Confidence >= 60).map((item) => item.DetectedText)
};

const area = (face) => (face.BoundingBox?.Width || 0) * (face.BoundingBox?.Height || 0);
const realFaces = (faces, confidence = 90) => faces.filter((face) => face.Confidence >= confidence).sort((a, b) => area(b) - area(a));
const has = (labels, names, confidence) => labels.some((label) => names.has(label.Name) && label.Confidence >= confidence);
const hits = (lines, words) => { const text = lines.join(' '); return words.filter((word) => word.test(text)).length; };

const judgeFace = (faces, labels, { front }) => {
  if (has(labels, NOT_REAL, 90)) return rejected('Looks like a drawing or a figure', 'This does not look like a photo of a real person. Take a photo of your own face.');
  const [main, second] = realFaces(faces, front ? 90 : 80);
  if (!main) {
    // A head turned to the side can hide the face from the detector; a person must still be there.
    if (!front && has(labels, new Set(['Person', 'Head', 'Face']), 85)) return unclear('Person seen, face turned too far to check');
    return rejected('No face found', 'We cannot see a face in this photo. Take it in good light with your whole face in view.');
  }
  if (area(main) < 0.03) return rejected('Face too small', 'Your face is too far away. Move closer and take the photo again.');
  if (second && area(second) > area(main) * 0.4) return rejected('More than one person', 'There is more than one person in this photo. Take it with only you in view.');
  if (front && main.Sunglasses?.Value && main.Sunglasses.Confidence >= 90) return rejected('Sunglasses', 'Take off your sunglasses and take the photo again.');
  if (front && main.FaceOccluded?.Value && main.FaceOccluded.Confidence >= 95) return rejected('Face covered', 'Part of your face is covered. Take the photo again with your whole face in view.');
  return passed('Face found');
};

const judgeLicence = (faces, lines) => {
  const words = hits(lines, LICENCE_WORDS);
  const face = realFaces(faces, 80).length > 0;
  if (face && words >= 2) return passed('Face and licence details found');
  if (words === 0) return rejected('Not a licence', 'This does not look like a driving licence. Take a clear photo of the front of your licence, with every corner in view.');
  return unclear(face ? 'Few licence details could be read' : 'No face could be seen on the licence');
};

const judgePaper = (lines, words, name) => {
  const found = hits(lines, words);
  if (found >= 2) return passed('Wording found');
  if (found === 0) return rejected(`Not a ${name} document`, `This does not look like your vehicle ${name}. Take a clear photo of the whole document, close enough to read.`);
  return unclear('Little of the document could be read');
};

const judgeCar = (labels) => {
  if (has(labels, VEHICLES, 80)) return passed('Car found');
  if (has(labels, VEHICLES, 60)) return unclear('Might be a car');
  return rejected('No car found', 'We cannot see a car in this photo. Take it again with the whole car in view.');
};

const judgePlate = (labels, lines) => {
  const onCar = has(labels, new Set([...VEHICLES, 'License Plate']), 60);
  // Any line that could be a plate: 2 to 8 letters and digits once spaces and dashes go.
  const readable = lines.some((line) => { const plate = line.replace(/[^a-z0-9]/gi, ''); return plate.length >= 2 && plate.length <= 8; });
  if (onCar && readable) return passed('Plate found');
  if (!onCar) return rejected('No plate found', 'We cannot see a licence plate in this photo. Take it close up, straight on.');
  return rejected('Plate not readable', 'We cannot read the plate in this photo. Move closer and take it again.');
};

/** Never throws: when AWS cannot be asked, the photo is accepted and an admin looks at it. */
const checkPhoto = async (kind, bytes, contentType, look = aws) => {
  if (contentType === 'application/pdf') return unchecked('PDF: check by hand');
  if (look === aws && !isReady()) return unchecked('Photo checks are not switched on');
  try {
    if (kind.startsWith('photo_')) {
      const [faces, labels] = await Promise.all([look.faces(bytes), look.labels(bytes)]);
      return judgeFace(faces, labels, { front: kind === 'photo_front' });
    }
    if (kind === 'license') { const [faces, lines] = await Promise.all([look.faces(bytes), look.lines(bytes)]); return judgeLicence(faces, lines); }
    if (kind === 'insurance') return judgePaper(await look.lines(bytes), INSURANCE_WORDS, 'insurance');
    if (kind === 'registration') return judgePaper(await look.lines(bytes), REGISTRATION_WORDS, 'registration');
    if (kind === 'car_plate') { const [labels, lines] = await Promise.all([look.labels(bytes), look.lines(bytes)]); return judgePlate(labels, lines); }
    if (kind.startsWith('car_')) return judgeCar(await look.labels(bytes));
    return unchecked('No check for this photo');
  } catch (error) {
    if (['InvalidImageFormatException', 'ImageTooLargeException', 'InvalidParameterException'].includes(error.name)) return rejected('Not a readable image', 'This photo could not be opened. Take it again.');
    console.warn(`Photo check unavailable (${kind})`, error.name, error.message);
    return unchecked('Photo checks unavailable');
  }
};

/** Checks stored uploads at the same time. Returns { kind: result }. */
const checkStored = async (documents) => {
  const { supabaseAdmin } = require('../config/supabase');
  const { BUCKET } = require('./verification');
  return Object.fromEntries(await Promise.all(Object.entries(documents).map(async ([kind, path]) => {
    try {
      const { data, error } = await supabaseAdmin.storage.from(BUCKET).download(path);
      if (error) throw error;
      return [kind, await checkPhoto(kind, Buffer.from(await data.arrayBuffer()), data.type)];
    } catch (error) {
      console.warn(`Photo could not be read for checking (${kind})`, error.message);
      return [kind, unchecked('Upload could not be read')];
    }
  })));
};

module.exports = { checkPhoto, checkStored, judgeFace, judgeLicence, judgePaper, judgeCar, judgePlate, INSURANCE_WORDS, REGISTRATION_WORDS };

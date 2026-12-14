// Vehicle identification numbers (VINs): checked on this server, then decoded with the
// free US government database (NHTSA vPIC, no key needed) so an admin can see whether
// the car the driver typed in is the car the VIN belongs to.

const VPIC_URL = 'https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues';
const LETTER_VALUES = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
// Short names people type, and the name the VIN database uses.
const MAKE_ALIASES = { chevy: 'chevrolet', vw: 'volkswagen', merc: 'mercedesbenz', mercedes: 'mercedesbenz', benz: 'mercedesbenz', landrover: 'landrover', rangerover: 'landrover', mini: 'mini' };

const normalizeVin = (value) => String(value || '').toUpperCase().replace(/[\s.\-]/g, '');

/** The 9th character every US VIN carries since 1981: catches almost every typing mistake. */
const checkDigit = (vin) => {
  const sum = [...vin].reduce((total, char, index) => total + (/\d/.test(char) ? Number(char) : LETTER_VALUES[char] || 0) * WEIGHTS[index], 0);
  const remainder = sum % 11;
  return remainder === 10 ? 'X' : String(remainder);
};

/** null when the VIN looks right, else a message for the driver. */
const vinError = (value) => {
  const vin = normalizeVin(value);
  if (vin.length !== 17) return 'A VIN has 17 letters and numbers. It is on your registration, insurance card and the driver-side dashboard.';
  if (/[IOQ]/.test(vin)) return 'A VIN never has the letters I, O or Q. They are probably the numbers 1 and 0.';
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return 'A VIN has only letters and numbers.';
  if (checkDigit(vin) !== vin[8]) return 'That VIN does not add up. Check each character against your registration.';
  return null;
};

const title = (text) => String(text || '').toLowerCase().replace(/(^|[\s-])\S/g, (match) => match.toUpperCase());
const simple = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const makeKey = (text) => MAKE_ALIASES[simple(text)] || simple(text);

/**
 * Looks the VIN up. Returns { make, model, year, bodyClass, doors, vehicleType }, or null when
 * the database has no car for it. Throws (code 'unavailable') when the database cannot be reached.
 */
const decodeVin = async (value, { fetchImpl = fetch, timeoutMs = 8000 } = {}) => {
  const vin = normalizeVin(value);
  let row;
  try {
    const response = await fetchImpl(`${VPIC_URL}/${encodeURIComponent(vin)}?format=json`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`VIN database answered ${response.status}`);
    row = (await response.json())?.Results?.[0];
  } catch (error) {
    throw Object.assign(new Error('The VIN database is not answering right now.'), { code: 'unavailable', cause: error });
  }
  if (!row || !row.Make || !row.ModelYear) return null;
  return {
    make: title(row.Make),
    model: row.Model || '',
    year: String(row.ModelYear),
    bodyClass: row.BodyClass || '',
    doors: row.Doors ? Number(row.Doors) : null,
    vehicleType: title(row.VehicleType || '')
  };
};

/** Which of the typed make, model and year differ from what the VIN says. */
const differences = (decoded, typed) => {
  const result = [];
  const typedMake = makeKey(typed.make);
  const vinMake = makeKey(decoded.make);
  if (!typedMake || !vinMake || !(typedMake.startsWith(vinMake) || vinMake.startsWith(typedMake))) result.push('make');
  const typedModel = simple(typed.model);
  const vinModel = simple(decoded.model);
  if (vinModel && !(typedModel && (typedModel.includes(vinModel) || vinModel.includes(typedModel)))) result.push('model');
  if (String(typed.year || '').trim() !== decoded.year) result.push('year');
  return result;
};

/**
 * What is stored with the car for the admin: matched, mismatch (with the fields), unknown
 * (database has no car for that VIN) or unavailable (database down; an admin checks by hand).
 */
const checkVehicleVin = async (vehicle, options) => {
  const checkedAt = new Date().toISOString();
  try {
    const decoded = await decodeVin(vehicle.vin, options);
    if (!decoded) return { status: 'unknown', checkedAt };
    const mismatches = differences(decoded, vehicle);
    return { status: mismatches.length ? 'mismatch' : 'matched', mismatches, decoded, checkedAt };
  } catch (error) {
    if (error.code !== 'unavailable') throw error;
    console.warn('VIN check unavailable', error.cause?.message || error.message);
    return { status: 'unavailable', checkedAt };
  }
};

module.exports = { normalizeVin, vinError, checkDigit, decodeVin, differences, checkVehicleVin };

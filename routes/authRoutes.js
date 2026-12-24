const express = require('express');
const jwt = require('jsonwebtoken');
const { protect, BLOCKED_MESSAGE } = require('../middleware/authMiddleware');
const { createRateLimiter, parsePositiveInt } = require('../middleware/rateLimitMiddleware');
const { supabaseAdmin, supabaseAuth } = require('../config/supabase');
const { fetchUserById, upsertProfileRow } = require('../lib/repository');
const { sendError } = require('../lib/http');
const { TERMS_VERSION } = require('../lib/account');
const emailCodes = require('../lib/emailCodes');

const router = express.Router();

const authRateLimitWindowMs = parsePositiveInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000);
const authRateLimitMaxAttempts = parsePositiveInt(process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS, 20);
const authLimiter = createRateLimiter({
  windowMs: authRateLimitWindowMs,
  max: authRateLimitMaxAttempts,
  message: 'Too many authentication attempts. Please try again shortly.',
  keyPrefix: 'auth'
});

// Per address, whoever is asking: nobody's inbox gets flooded and codes cannot be guessed.
const byEmail = (req) => (typeof req.body?.email === 'string' && req.body.email.trim() ? req.body.email.trim().toLowerCase().slice(0, 254) : null);
const emailLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 6, message: 'Too many emails sent to this address. Try again in an hour.', keyPrefix: 'email-code', keyGenerator: byEmail });
const guessLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many wrong codes. Try again in 15 minutes.', keyPrefix: 'code-guess', keyGenerator: byEmail });
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const VALID_ROLES = new Set(['parent', 'driver']);
const VERIFICATION_REQUIRED_RESPONSE = {
  requiresEmailVerification: true,
  message: 'We emailed you a code. Enter it to finish.'
};
const normalizeEmail = (value = '') => value.trim().toLowerCase();

// `tv` ties the token to profiles.token_version; bumping it revokes the token.
const generateToken = (user) => jwt.sign({ id: user.id, tv: user.tokenVersion || 0 }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '30d' });

// Face or fingerprint sign-in. The phone keeps this key behind its own biometric lock and swaps it for a
// session. It carries `sub`, not `id`, so it is never accepted as a session itself; changing the password
// or logging out everywhere (token_version) ends it like any other token.
const DEVICE_AUDIENCE = 'kidride-device';
const generateDeviceToken = (user) => jwt.sign({ sub: user.id, tv: user.tokenVersion || 0 }, process.env.JWT_SECRET, { algorithm: 'HS256', audience: DEVICE_AUDIENCE, expiresIn: '90d' });

const formatAuthUser = (user, token) => {
  const payload = {
    id: user.id,
    _id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    phone: user.phone || null,
    photoUrl: user.photoUrl || null,
    children: user.children || [],
    isVerifiedDriver: !!user.isVerifiedDriver,
    driverApplicationStatus: user.driverApplicationStatus || 'none',
    vehicle: user.vehicle || {}
  };

  if (token) {
    payload.token = token;
  }

  return payload;
};

const createProfilePayload = ({ id, name, email, role }) => ({
  id,
  name,
  email,
  role,
  phone: null,
  photo_url: null,
  is_verified_driver: false,
  driver_application_status: 'none',
  vehicle: {}
});

const resolveAuthenticatedUser = async (userId, includeToken = false, authUser = null) => {
  let user = await fetchUserById(userId);
  if (!user && authUser) {
    // An auth account without a profile (dashboard-created, or a registration
    // whose profile write failed) gets one rebuilt from its signup metadata.
    // Role is limited to parent/driver; admins are never created here.
    const metadata = authUser.user_metadata || {};
    const role = VALID_ROLES.has(metadata.role) ? metadata.role : 'parent';
    const email = normalizeEmail(authUser.email || '');
    await upsertProfileRow(createProfilePayload({
      id: userId,
      name: (typeof metadata.name === 'string' && metadata.name.trim()) || email.split('@')[0] || 'KidRide user',
      email,
      role
    }));
    user = await fetchUserById(userId);
  }
  if (!user) {
    throw new Error('Unable to load account profile');
  }
  if (user.isBlocked) {
    // Never issue a token to a blocked account.
    throw Object.assign(new Error(BLOCKED_MESSAGE), { status: 403 });
  }

  return formatAuthUser(user, includeToken ? generateToken(user) : undefined);
};

router.post('/register', authLimiter, emailLimiter, async (req, res) => {
  const { name, email, password, role } = req.body;
  const normalizedName = typeof name === 'string' ? name.trim() : '';
  const normalizedEmail = typeof email === 'string' ? normalizeEmail(email) : '';
  const normalizedRole = typeof role === 'string' ? role.trim().toLowerCase() : 'parent';

  if (!normalizedName || !normalizedEmail || !password) {
    return res.status(400).json({ message: 'name, email, and password are required' });
  }

  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    return res.status(400).json({ message: 'Password must be 8 to 72 characters' });
  }
  if (normalizedName.length > 80 || normalizedEmail.length > 254) {
    return res.status(400).json({ message: 'Name or email is too long' });
  }
  if (!EMAIL.test(normalizedEmail)) {
    return res.status(400).json({ message: 'Enter a valid email address' });
  }

  if (!VALID_ROLES.has(normalizedRole)) {
    return res.status(400).json({ message: 'role must be parent or driver' });
  }

  // Sign-up records agreement to the Terms of Service and Privacy Policy.
  if (req.body.acceptTerms !== true) {
    return res.status(400).json({ message: 'Please agree to the Terms of Service and Privacy Policy' });
  }

  try {
    // The account stays unconfirmed, and cannot be signed in to, until the emailed code comes back.
    const { user, code } = await emailCodes.createUnconfirmed({ email: normalizedEmail, password, name: normalizedName, role: normalizedRole });

    if (!user) {
      // Already a confirmed account. Answer exactly the same, so sign-up cannot be used to find
      // out who has one, and email its owner a sign-in code instead.
      await emailCodes.requestCode(normalizedEmail);
      return res.status(202).json(VERIFICATION_REQUIRED_RESPONSE);
    }

    await upsertProfileRow(createProfilePayload({ id: user.id, name: normalizedName, email: normalizedEmail, role: normalizedRole }));
    // Best-effort until the legal migration has run: never block a sign-up on it.
    try {
      const { error: termsError } = await supabaseAdmin.from('profiles')
        .update({ terms_accepted_at: new Date().toISOString(), terms_version: TERMS_VERSION })
        .eq('id', user.id);
      if (termsError) throw termsError;
    } catch (termsError) {
      console.error('Could not record terms acceptance', termsError?.message);
    }

    // If the email cannot be sent the person is told, and signing up again simply sends a new code.
    await emailCodes.sendCode(normalizedEmail, code, 'confirm');
    return res.status(202).json(VERIFICATION_REQUIRED_RESPONSE);
  } catch (error) {
    return sendError(res, error, 'Unable to create account right now');
  }
});

// Email a one-time code: to sign in without a password, or another one for a new account.
// The answer is the same whether or not the email has an account.
router.post('/send-code', authLimiter, emailLimiter, async (req, res) => {
  const email = typeof req.body.email === 'string' ? normalizeEmail(req.body.email) : '';
  if (!EMAIL.test(email)) return res.status(400).json({ message: 'Enter your email address' });
  try { await emailCodes.requestCode(email); }
  catch (error) { console.error('Sign-in code request failed', error.message); }
  return res.json({ message: 'If that email has a KidRide account, a code is on its way. Check your spam folder too.' });
});

// Swap the emailed code for a session. A new account is confirmed by this, and its password is set to
// the one sent here (see lib/emailCodes.js).
router.post('/verify-code', authLimiter, guessLimiter, async (req, res) => {
  const email = typeof req.body.email === 'string' ? normalizeEmail(req.body.email) : '';
  const { code, password } = req.body;
  if (!EMAIL.test(email) || typeof code !== 'string' || !code.trim()) return res.status(400).json({ message: 'Enter the code from your email' });
  if (password !== undefined && (typeof password !== 'string' || password.length < 8 || password.length > 72)) return res.status(400).json({ message: 'Password must be 8 to 72 characters' });
  try {
    const user = await emailCodes.redeemCode(email, code, password);
    if (!user) return res.status(400).json({ message: 'That code is wrong or has expired. Check it, or ask for a new one.', code: 'bad_code' });
    return res.json(await resolveAuthenticatedUser(user.id, true, user));
  } catch (error) {
    return sendError(res, error, 'Unable to check the code right now');
  }
});

router.post('/login', authLimiter, async (req, res) => {
  const { email, password } = req.body;
  const normalizedEmail = typeof email === 'string' ? normalizeEmail(email) : '';

  if (!normalizedEmail || typeof password !== 'string' || !password) {
    return res.status(400).json({ message: 'email and password are required' });
  }

  try {
    const { data, error } = await supabaseAuth.auth.signInWithPassword({
      email: normalizedEmail,
      password
    });

    if (error?.code === 'email_not_confirmed' || (data?.user && !data.user.email_confirmed_at)) {
      return res.status(403).json({ message: 'Please confirm your email address before logging in.', code: 'email_not_confirmed' });
    }

    // Supabase answers wrong credentials with a 4xx; anything else (network
    // failure, 5xx) must not be reported to the user as a wrong password.
    if (error && !(Number(error.status) >= 400 && Number(error.status) < 500)) {
      console.error('Login could not reach the auth service', error);
      return res.status(503).json({ message: 'KidRide is having trouble connecting. Please try again in a moment.' });
    }

    if (error || !data.user) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const userPayload = await resolveAuthenticatedUser(data.user.id, true, data.user);
    return res.json(userPayload);
  } catch (error) {
    return sendError(res, error, 'Unable to log in right now');
  }
});

// The phone apps call this when they open, so people who use them stay signed in. The website does not:
// its sessions end 30 days after signing in.
router.post('/renew', protect, (req, res) => res.json({ token: generateToken(req.user) }));

router.post('/device-token', protect, (req, res) => res.json({ deviceToken: generateDeviceToken(req.user) }));

router.post('/device-login', authLimiter, async (req, res) => {
  const ended = () => res.status(401).json({ message: 'Face or fingerprint sign-in has expired on this phone. Sign in another way, then turn it on again.', code: 'device_expired' });
  let decoded;
  try { decoded = jwt.verify(req.body.deviceToken, process.env.JWT_SECRET, { algorithms: ['HS256'], audience: DEVICE_AUDIENCE }); }
  catch { return ended(); }
  try {
    const user = await fetchUserById(decoded.sub);
    if (!user || (Number(decoded.tv) || 0) !== (user.tokenVersion || 0)) return ended();
    return res.json(await resolveAuthenticatedUser(user.id, true));
  } catch (error) { return sendError(res, error, 'Unable to sign in right now'); }
});

// Forgot password. The answer is the same whether or not the email has an account.
router.post('/forgot-password', authLimiter, async (req, res) => {
  const email = typeof req.body.email === 'string' ? normalizeEmail(req.body.email) : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ message: 'Enter the email you signed up with' });
  try { await require('../lib/passwordReset').requestReset(email); }
  catch (error) { console.error('Password reset request failed', error); }
  return res.json({ message: 'If that email has a KidRide account, a reset link is on its way. It works for 30 minutes.' });
});

router.post('/reset-password', authLimiter, async (req, res) => {
  const { completeReset, validPassword } = require('../lib/passwordReset');
  if (!validPassword(req.body.password)) return res.status(400).json({ message: 'Use at least 8 characters for your new password' });
  try {
    if (!await completeReset(req.body.token, req.body.password)) return res.status(400).json({ message: 'This reset link has expired or was already used. Ask for a new one.' });
    return res.json({ message: 'Password changed. Log in with your new password.' });
  } catch (error) { return sendError(res, error, 'Unable to reset the password right now'); }
});

// Logging out ends only this device's session (the app discards its token).
// { everywhere: true } revokes every token issued to this account (all devices);
// the conditional update makes concurrent calls harmless.
router.post('/logout', protect, async (req, res) => {
  if (req.body?.everywhere !== true) return res.json({ loggedOut: true });
  try {
    const { error } = await supabaseAdmin
      .from('profiles')
      .update({ token_version: req.user.tokenVersion + 1 })
      .eq('id', req.user.id)
      .eq('token_version', req.user.tokenVersion);
    if (error) throw error;
    return res.json({ loggedOut: true });
  } catch (error) {
    return sendError(res, error, 'Unable to log out right now');
  }
});

router.get('/me', protect, async (req, res) => {
  try {
    return res.json(formatAuthUser(req.user));
  } catch (error) {
    return sendError(res, error);
  }
});

module.exports = router;

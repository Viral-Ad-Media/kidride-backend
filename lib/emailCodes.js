// One-time codes by email: they confirm the address of a new account and sign people
// in without a password. Supabase makes and checks the code (it works once and expires),
// so nothing is stored here; the email itself goes out through Resend.
const { randomBytes } = require('node:crypto');
const { supabaseAdmin, supabaseAuth } = require('../config/supabase');

const CODE = /^\d{6,10}$/;
const cleanCode = (value) => (typeof value === 'string' ? value.replace(/[\s-]/g, '') : '');
const frontendUrl = () => (process.env.FRONTEND_URLS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)[0] || 'http://localhost:3001';
const sendFailed = () => Object.assign(new Error('We could not send the email just now. Please try again in a moment.'), { status: 503, code: 'email_not_sent' });

const COPY = {
  confirm: { subject: 'is your KidRide code', title: 'Confirm your email', text: 'Enter this code in KidRide to finish creating your account.' },
  login: { subject: 'is your KidRide sign-in code', title: 'Sign in to KidRide', text: 'Enter this code in KidRide to sign in.' }
};

const sendCode = async (to, code, purpose) => {
  if (!process.env.RESEND_API_KEY) { console.error('Email code not sent: RESEND_API_KEY is not set'); throw sendFailed(); }
  const copy = COPY[purpose];
  // App versions from before codes existed have nowhere to type one, so a new account can also confirm on the website.
  const page = purpose === 'confirm' ? `${frontendUrl()}/#/verify-email?email=${encodeURIComponent(to)}` : null;
  const html = `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#14213D">
    <h1 style="font-size:20px;margin:0 0 12px">${copy.title}</h1>
    <p style="font-size:16px;line-height:1.5;color:#5B6478">${copy.text}</p>
    <p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:20px 0">${code}</p>
    <p style="font-size:14px;line-height:1.5;color:#5B6478">It works once and expires soon. KidRide will never ask you for this code by phone or message.</p>
    ${page ? `<p style="font-size:14px;color:#5B6478">Nowhere to type it in your app? <a href="${page}" style="color:#0369A1">Confirm on the website</a>.</p>` : ''}
    <p style="font-size:12px;color:#5B6478;margin-top:24px">If this wasn't you, ignore this email. Nobody can get in without the code.</p></div>`;
  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || 'KidRide <onboarding@resend.dev>', to: [to], subject: `${code} ${copy.subject}`, html,
        text: `${copy.text}\n\n${code}\n\nIt works once and expires soon.${page ? `\n\nNowhere to type it? Confirm on the website: ${page}` : ''}\n\nIf this wasn't you, ignore this email.`
      }),
      signal: AbortSignal.timeout(10000)
    });
  } catch (error) { console.error('Email code not sent', error.message); throw sendFailed(); }
  if (!response.ok) { console.error('Email code not sent', response.status, (await response.text().catch(() => '')).slice(0, 300)); throw sendFailed(); }
};

const makeCode = async (email) => {
  const { data, error } = await supabaseAdmin.auth.admin.generateLink({ type: 'magiclink', email });
  if (error) throw error;
  if (!data?.properties?.email_otp) throw new Error('No code was made');
  return data.properties.email_otp;
};

const accountFor = async (email) => {
  const { data: profile, error } = await supabaseAdmin.from('profiles').select('id, email, is_blocked').eq('email', email).maybeSingle();
  if (error) throw error;
  if (!profile || profile.is_blocked) return null;
  const { data, error: authError } = await supabaseAdmin.auth.admin.getUserById(profile.id);
  if (authError || !data?.user) return null;
  return { id: profile.id, confirmed: Boolean(data.user.email_confirmed_at) };
};

/**
 * Creates the account unconfirmed, whatever Supabase's "Confirm email" switch says, and
 * returns { user, code }. For an address that already has a confirmed account, user is null.
 */
const createUnconfirmed = async ({ email, password, name, role }) => {
  const { data, error } = await supabaseAdmin.auth.admin.generateLink({ type: 'signup', email, password, options: { data: { name, role } } });
  if (error) {
    if (['email_exists', 'user_already_exists'].includes(error.code)) return { user: null, code: null };
    if (error.code === 'weak_password') throw Object.assign(new Error('Choose a stronger password.'), { status: 400 });
    if (['validation_failed', 'email_address_invalid'].includes(error.code)) throw Object.assign(new Error('Enter a valid email address'), { status: 400 });
    throw error;
  }
  if (!data?.user || !data.properties?.email_otp) throw new Error('No code was made');
  return { user: data.user, code: data.properties.email_otp };
};

/** Emails a code if there is an account to sign in to. Silent otherwise, so emails cannot be probed. */
const requestCode = async (email) => {
  // Checked first: Supabase would create an account for an address it does not know.
  const account = await accountFor(email);
  if (!account) return;
  await sendCode(email, await makeCode(email), account.confirmed ? 'login' : 'confirm');
};

/** The Supabase user the code belongs to, or null for a wrong, used or expired code. */
const redeemCode = async (email, value, password) => {
  const code = cleanCode(value);
  if (!CODE.test(code)) return null;
  const before = await accountFor(email);
  let user = null;
  // A sign-up code and a sign-in code are different types to Supabase.
  for (const type of before && !before.confirmed ? ['email', 'signup'] : ['email']) {
    const { data, error } = await supabaseAuth.auth.verifyOtp({ email, token: code, type });
    if (!error && data?.user) { user = data.user; break; }
    if (error && !(Number(error.status) >= 400 && Number(error.status) < 500)) throw error;
  }
  if (!user) return null;
  // Until now anyone could have signed up with this address and picked the password. Only the
  // person holding the code sets it; without one, the old password simply stops working.
  if (before && !before.confirmed) {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, { password: password || randomBytes(32).toString('hex') });
    if (error) throw error;
  }
  return user;
};

module.exports = { createUnconfirmed, sendCode, requestCode, redeemCode, makeCode, cleanCode };

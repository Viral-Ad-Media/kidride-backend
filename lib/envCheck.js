// Startup review of configuration. Required variables are enforced by
// config/db.js; this only warns about production settings that are missing or
// weak, by name, in the server log. Values are never logged.
const { keyInfo } = require('./stripeApi');

const RECOMMENDED_IN_PRODUCTION = [
  ['FRONTEND_URLS', 'browsers from the live site are blocked by CORS'],
  ['CRON_SECRET', 'scheduled jobs cannot authenticate'],
  ['GOOGLE_ROUTES_API_KEY', 'every fare quote falls back to the minimum fare'],
  ['RESEND_API_KEY', 'ride emails are not sent'],
  ['VAPID_PRIVATE_KEY', 'browser push alerts are off'],
  ['SENTRY_DSN', 'server errors are only in the Vercel log']
];

const isProduction = () => process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production';

const reviewEnvironment = (env = process.env) => {
  const warnings = [];
  const production = env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';
  const jwtSecret = env.JWT_SECRET?.trim() || '';
  if (jwtSecret && jwtSecret.length < 32) warnings.push('JWT_SECRET is shorter than 32 characters; use a long random value');
  if (production) {
    for (const [name, effect] of RECOMMENDED_IN_PRODUCTION) {
      if (!env[name]?.trim()) warnings.push(`${name} is not set: ${effect}`);
    }
    const origins = (env.FRONTEND_URLS || '').split(',').map(origin => origin.trim()).filter(Boolean);
    if (origins.some(origin => origin.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
      warnings.push('FRONTEND_URLS contains a non-HTTPS origin');
    }
    const paymentsOn = env.PAYMENTS_ENABLED !== 'false' && env.STRIPE_SECRET_KEY && env.STRIPE_PUBLISHABLE_KEY;
    if (paymentsOn && !env.STRIPE_WEBHOOK_SECRET?.trim()) warnings.push('STRIPE_WEBHOOK_SECRET is not set: payments confirmed by a parent\'s bank are only updated when the parent returns to the app');
    if (env.STRIPE_SECRET_KEY && !env.STRIPE_PUBLISHABLE_KEY) warnings.push('STRIPE_PUBLISHABLE_KEY is not set: card payments stay off');
    const stripeKey = keyInfo(env.STRIPE_SECRET_KEY);
    if (env.STRIPE_SECRET_KEY?.trim() && !stripeKey) warnings.push('STRIPE_SECRET_KEY is not a Stripe secret key (rk_... or sk_...): payments and the ID check stay off');
    if (stripeKey?.mode === 'test') warnings.push('Stripe is in test mode: no real money moves');
    if (stripeKey?.mode === 'live' && !stripeKey.restricted) warnings.push('STRIPE_SECRET_KEY is a full-access live key: use a restricted key (rk_live_...) with only the permissions in lib/stripeApi.js REQUIRED_PERMISSIONS');
    if (env.NODE_ENV !== 'production') warnings.push('NODE_ENV is not "production": rate limits use per-instance memory');
  }
  return warnings;
};

const logEnvironmentWarnings = () => {
  for (const warning of reviewEnvironment()) console.warn(`[config] ${warning}`);
};

module.exports = { reviewEnvironment, logEnvironmentWarnings, isProduction };

// Checks the Stripe key in .env without printing it: which kind it is, and whether
// it can reach each part of Stripe KidRide uses. Only harmless reads are made
// (list one item); nothing is created or changed.
//
//   npm run stripe:check
//
// A read that works means the permission is at least Read. Set every one to Write
// in the Stripe dashboard: Write includes Read, and the backend needs to write.

require('dotenv').config({ quiet: true });
const { keyInfo, REQUIRED_PERMISSIONS } = require('../lib/stripeApi');

const main = async () => {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  const info = keyInfo(key);
  if (!info) {
    console.log(key ? 'STRIPE_SECRET_KEY is set but is not a Stripe secret key (it should start rk_ or sk_).' : 'STRIPE_SECRET_KEY is not set in .env.');
    process.exitCode = 1;
    return;
  }
  console.log(`Key: ${info.restricted ? 'restricted (good)' : 'FULL ACCESS (use a restricted key instead)'}, ${info.mode} mode`);
  console.log(`Publishable key: ${/^pk_(test|live)_/.test(process.env.STRIPE_PUBLISHABLE_KEY || '') ? 'set' : 'missing'}`);
  if (/^pk_(test|live)_/.test(process.env.STRIPE_PUBLISHABLE_KEY || '') && !process.env.STRIPE_PUBLISHABLE_KEY.startsWith(`pk_${info.mode}_`)) {
    console.log('  The publishable key is from the other mode: both must be test, or both live.');
  }
  for (const name of ['STRIPE_WEBHOOK_SECRET', 'STRIPE_CONNECT_WEBHOOK_SECRET', 'STRIPE_IDENTITY_WEBHOOK_SECRET']) {
    console.log(`${name}: ${/^whsec_/.test(process.env[name] || '') ? 'set' : 'missing'}`);
  }
  console.log('');
  let problems = 0;
  for (const permission of REQUIRED_PERMISSIONS) {
    if (!permission.probe) {
      console.log(`  ?   ${permission.name}: cannot be checked by reading; make sure it is Write (${permission.why})`);
      continue;
    }
    const response = await fetch(`https://api.stripe.com/v1${permission.probe}`, {
      headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': '2024-06-20' },
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      console.log(`  ok  ${permission.name}`);
      continue;
    }
    problems += 1;
    // Stripe's messages name the missing permission or the product to switch on; the key itself is masked in them.
    console.log(`  NO  ${permission.name} (${permission.why}): ${data?.error?.message || `HTTP ${response.status}`}`);
  }
  console.log(problems ? `\n${problems} problem(s). Fix them in the Stripe dashboard, then run this again.` : '\nEverything the backend needs can be reached.');
  if (problems) process.exitCode = 1;
};

main().catch((error) => {
  console.error(`Could not reach Stripe: ${error.message}`);
  process.exitCode = 1;
});

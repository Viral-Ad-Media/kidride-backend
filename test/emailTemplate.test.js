const test = require('node:test');
const assert = require('node:assert/strict');
const { renderEmail } = require('../lib/emailTemplate');

test('the email carries the logo, the code and the button', () => {
  process.env.FRONTEND_URLS = 'https://site.test/, https://other.test';
  const html = renderEmail({ title: 'Hello', body: 'Body', code: '123456', button: { label: 'Open', url: 'https://site.test/#/x?a=1&b=2' } });
  assert.match(html, /src="https:\/\/site\.test\/email-logo\.png"/);
  assert.match(html, />123456</);
  assert.match(html, /href="https:\/\/site\.test\/#\/x\?a=1&amp;b=2"/);
});

test('names typed by users cannot add markup to an email', () => {
  const html = renderEmail({ title: '<img src=x>', body: '"><script>alert(1)</script>' });
  assert.ok(!html.includes('<script>') && !html.includes('<img src=x>'));
});

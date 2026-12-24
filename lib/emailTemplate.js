// The one look for every KidRide email: logo on the sky gradient, white card, brand button.
// Tables and inline styles because Outlook and Gmail ignore most modern CSS. The logo is a
// PNG on the website because mail apps do not show SVG; the alt text covers blocked images.
const frontendUrl = () => (process.env.FRONTEND_URLS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)[0] || 'http://localhost:3001';
const FONT = "'Plus Jakarta Sans','Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const paragraph = (text, style) => `<p style="margin:0;font-family:${FONT};${style}">${text}</p>`;

/**
 * Every value is plain text and is escaped here. `code` is shown large, `button` is the main
 * action, `aside` a quieter link under it, `footnote` the small print inside the card.
 */
const renderEmail = ({ preheader, title, body, code, button, aside, footnote }) => {
  const logo = `${frontendUrl()}/email-logo.png`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only"><title>${escape(title)}</title></head>
<body style="margin:0;padding:0;background:#EAF1F7;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escape(preheader || body)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EAF1F7"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#FFFFFF;border-radius:24px;overflow:hidden">
<tr><td align="center" bgcolor="#BAE6FD" style="background:#BAE6FD;background-image:linear-gradient(160deg,#7DD3FC 0%,#BAE6FD 50%,#F0F9FF 100%);padding:28px 24px">
<img src="${escape(logo)}" width="200" height="48" alt="KidRide" style="display:block;border:0;width:200px;height:48px;font-family:${FONT};font-size:26px;font-weight:800;color:#14213D"></td></tr>
<tr><td style="padding:32px 28px 28px">
${paragraph(escape(title), 'font-size:24px;line-height:1.25;font-weight:800;letter-spacing:-0.4px;color:#14213D')}
${paragraph(escape(body), 'padding-top:10px;font-size:16px;line-height:1.55;color:#5B6478')}
${code ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:24px"><tr><td align="center" style="background:#F0F9FF;border:1px solid #BAE6FD;border-radius:16px;padding:20px 8px;font-family:${FONT};font-size:34px;line-height:1.1;font-weight:800;letter-spacing:6px;color:#14213D">${escape(code)}</td></tr></table>` : ''}
${button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px"><tr><td bgcolor="#38BDF8" style="border-radius:999px"><a href="${escape(button.url)}" style="display:inline-block;padding:15px 28px;font-family:${FONT};font-size:16px;font-weight:700;color:#14213D;text-decoration:none">${escape(button.label)}</a></td></tr></table>` : ''}
${footnote ? paragraph(escape(footnote), 'padding-top:22px;font-size:14px;line-height:1.55;color:#5B6478') : ''}
${aside ? paragraph(`${escape(aside.text)} <a href="${escape(aside.url)}" style="color:#0369A1;font-weight:700;text-decoration:none">${escape(aside.label)}</a>`, 'padding-top:14px;font-size:14px;line-height:1.55;color:#5B6478') : ''}
</td></tr></table>
${paragraph('KidRide. Safe rides for your kids.', 'padding:20px 16px 0;font-size:12px;line-height:1.5;color:#5B6478')}
</td></tr></table></body></html>`;
};

module.exports = { renderEmail, frontendUrl };

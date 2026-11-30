// Builds the branded welcome email (HTML + plain-text fallback).
// Used by api/stripe-webhook.js. Edit the wording here; nothing else needs to change.

const SITE = 'https://www.bloupiforbloggers.com';

const STEPS = [
  {
    title: 'Crawl your blog',
    body: 'Open your dashboard, type your blog URL exactly as it appears in Google Search Console, and click <strong>Crawl posts</strong>. (Bloupi works with WordPress blogs only for now.)',
  },
  {
    title: 'Open the Data sources tab',
    body: 'This is the step people miss! Crawling only <em>lists</em> your posts. Click the <strong>Data sources</strong> tab and connect <strong>Google Search Console</strong>.',
  },
  {
    title: 'Run all 5 scans',
    body: 'Your WordPress crawl, Google Search Console data, <strong>broken links</strong>, <strong>keyword volume</strong>, and the <strong>AI content scan</strong>. Your results are only accurate once all five are done. The first run can take up to 5 minutes, and results are saved for 30 days so repeat scans are much faster. (Keyword volume waits for Search Console to finish, and starts by itself.)',
  },
  {
    title: 'Make the scoring yours',
    body: 'Open the <strong>Settings</strong> tab to customize your scoring for your blog. The glossary at the very bottom explains every flag.',
  },
  {
    title: 'Get your update report',
    body: 'Click <strong>✨ Report</strong> on any post for a customizable checklist. Tick what you want included, then use it yourself or hand it to your VA or your favorite AI tool.',
  },
  {
    title: 'Mark posts Done',
    body: 'When you finish a post, click <strong>✓ Done</strong>. Bloupi starts measuring the change in clicks, impressions and rankings from that moment.',
    accent: true,
  },
];

function fmtDate(d) {
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function buildWelcomeEmail({ tier = 'reports', trialEnd = null, logoUrl = `${SITE}/assets/bloupi-email-logo.png` } = {}) {
  const price = tier === 'reports' ? '$35' : '$20';
  const planName = tier === 'reports' ? 'Reports' : 'Dashboard';
  const billing = trialEnd
    ? `Your free trial runs until <strong>${fmtDate(trialEnd)}</strong>. After that, your card is charged automatically (${price}/month, ${planName} plan) unless you cancel first.`
    : `Your ${planName} plan is ${price}/month, charged automatically until you cancel.`;
  const cancel = 'To cancel any time: sign in, open the <strong>Settings</strong> tab, and click <strong>Manage subscription</strong> in the first box.';

  const stepRows = STEPS.map((s, i) => `
    <tr>
      <td valign="top" width="52" style="padding:16px 0 16px 0;border-top:1px solid #dfe4f7;">
        <div style="width:36px;height:36px;line-height:36px;border-radius:18px;background:${s.accent ? '#e8703a' : '#2f4ff0'};color:#ffffff;font-weight:700;font-size:15px;text-align:center;">${i + 1}</div>
      </td>
      <td valign="top" style="padding:16px 0;border-top:1px solid #dfe4f7;">
        <div style="font-size:17px;font-weight:700;color:#16255c;margin:0 0 4px;">${s.title}</div>
        <div style="font-size:14px;line-height:1.55;color:#4a4d5e;">${s.body}</div>
      </td>
    </tr>`).join('');

  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Welcome to Bloupi</title></head>
<body style="margin:0;padding:0;background:#e9f0fd;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e9f0fd;">
<tr><td align="center" style="padding:28px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#f3f5ff;border-radius:20px;font-family:Arial,Helvetica,sans-serif;">
    <tr><td style="padding:32px 36px 8px;">
      <span style="display:inline-block;background:#2f4ff0;color:#ffffff;font-weight:700;font-size:13px;padding:7px 16px;border-radius:999px;">bloupi</span>
      <h1 style="font-family:'Baloo 2',Arial,Helvetica,sans-serif;font-size:30px;line-height:1.2;color:#16255c;margin:18px 0 8px;">Welcome to Bloupi! 🎉</h1>
      <p style="font-size:15px;line-height:1.6;color:#4a4d5e;margin:0;">Hi, I'm Kimmie, the travel blogger who built Bloupi. Thanks for starting. Here's how to get set up, step by step.</p>
    </td></tr>
    <tr><td align="center" style="padding:14px 36px 0;">
      <img src="${logoUrl}" width="170" alt="Bloupi" style="display:block;border:0;height:auto;">
    </td></tr>
    <tr><td style="padding:8px 36px 4px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${stepRows}
      </table>
    </td></tr>
    <tr><td align="center" style="padding:20px 36px 8px;">
      <a href="${SITE}/dashboard.html" style="display:inline-block;background:#2f4ff0;color:#ffffff;font-weight:700;font-size:16px;text-decoration:none;padding:15px 32px;border-radius:999px;">Open your dashboard</a>
    </td></tr>
    <tr><td style="padding:20px 36px 8px;">
      <div style="background:#ffffff;border:1px solid #dfe4f7;border-radius:14px;padding:14px 18px;font-size:13px;line-height:1.6;color:#4a4d5e;">
        💳 ${billing}<br>${cancel}
      </div>
    </td></tr>
    <tr><td style="padding:16px 36px 32px;">
      <p style="font-size:14px;line-height:1.6;color:#4a4d5e;margin:0 0 6px;">Questions? Just reply to this email. It comes straight to me.</p>
      <p style="font-size:14px;color:#16255c;font-weight:700;margin:0;">Kimmie</p>
    </td></tr>
  </table>
  <p style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#8a8d9e;margin:14px 0 0;">bloupi &middot; bloupiforbloggers.com</p>
</td></tr>
</table>
</body></html>`;

  const strip = (h) => h.replace(/<[^>]+>/g, '');
  const text = [
    'Welcome to Bloupi!',
    '',
    "Hi, I'm Kimmie, the travel blogger who built Bloupi. Thanks for starting. Here's how to get set up, step by step.",
    '',
    ...STEPS.map((s, i) => `${i + 1}. ${s.title}\n   ${strip(s.body)}`),
    '',
    `Open your dashboard: ${SITE}/dashboard.html`,
    '',
    strip(billing),
    strip(cancel),
    '',
    'Questions? Just reply to this email. It comes straight to me.',
    '',
    'Kimmie',
  ].join('\n');

  return { subject: 'Welcome to Bloupi! Here is how to get set up', html, text };
}

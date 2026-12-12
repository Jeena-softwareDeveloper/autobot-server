import { Hono } from 'hono';

const TERMS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Terms of Service — Jeenora</title>
  <style>
    :root {
      color-scheme: light;
      --ink: #1a1a1a;
      --muted: #555;
      --line: #e5e5e5;
      --bg: #fafafa;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Georgia, "Times New Roman", serif;
      line-height: 1.65;
      color: var(--ink);
      background: var(--bg);
    }
    main {
      max-width: 40rem;
      margin: 0 auto;
      padding: 2.5rem 1.25rem 4rem;
    }
    h1 {
      font-size: 1.75rem;
      font-weight: 700;
      margin: 0 0 0.35rem;
      letter-spacing: -0.02em;
    }
    .meta {
      color: var(--muted);
      font-size: 0.9rem;
      margin-bottom: 2rem;
      font-family: system-ui, sans-serif;
    }
    h2 {
      font-size: 1.15rem;
      margin: 1.75rem 0 0.5rem;
    }
    p, li { font-size: 1rem; }
    p { margin: 0 0 0.85rem; }
    ul { margin: 0 0 0.85rem; padding-left: 1.25rem; }
    li { margin-bottom: 0.35rem; }
    a { color: #0b57d0; }
    hr {
      border: none;
      border-top: 1px solid var(--line);
      margin: 2rem 0;
    }
    footer {
      font-family: system-ui, sans-serif;
      font-size: 0.85rem;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main>
    <h1>Terms of Service</h1>
    <p class="meta">Jeenora / Jeenora Business Bot · Last updated: December 12, 2026</p>

    <p>
      These Terms of Service (“Terms”) govern your access to and use of
      <strong>Jeenora</strong> and the <strong>Jeenora Business Bot</strong>
      (together, the “Service”), operated by Jeenora AI (“we”, “us”, or “our”).
      By creating an account, connecting integrations, or otherwise using the
      Service, you agree to these Terms.
    </p>

    <h2>1. Acceptance of terms</h2>
    <p>
      If you use the Service on behalf of a business or other entity, you
      represent that you have authority to bind that entity, and “you” includes
      that entity. If you do not agree to these Terms, do not use the Service.
    </p>

    <h2>2. Description of the service</h2>
    <p>
      Jeenora is an AI-powered business assistant that may include, depending on
      your plan and configuration:
    </p>
    <ul>
      <li>Conversational AI for business workflows, leads, and operations.</li>
      <li>Meta / WhatsApp Business messaging and related channel integrations.</li>
      <li>AI voice features (calls, transcripts, or related audio processing).</li>
      <li>Meta Ads and other advertising or marketing integrations you connect.</li>
      <li>APIs, dashboards, and tooling to manage workspaces and automations.</li>
    </ul>
    <p>
      Features may change over time. We may add, modify, or discontinue parts of
      the Service with reasonable notice where practicable.
    </p>

    <h2>3. Accounts and user responsibilities</h2>
    <ul>
      <li>Provide accurate registration information and keep credentials secure.</li>
      <li>Use the Service only for lawful business purposes and in compliance with applicable laws and platform policies (including Meta and WhatsApp policies).</li>
      <li>Do not misuse the Service, attempt unauthorized access, or interfere with other users or our systems.</li>
      <li>You are responsible for content you submit, messages you send, and how you configure automations and integrations.</li>
      <li>You must obtain any consents required from your customers or end users when messaging, calling, or processing their data through the Service.</li>
    </ul>

    <h2>4. Third-party platforms (including Meta)</h2>
    <p>
      Connecting Meta, WhatsApp, ads, voice, or other third-party services is
      optional and subject to those providers’ terms. <strong>We do not
      guarantee</strong> that Meta (or any other platform) will approve your app,
      Business Manager, ad account, WhatsApp Business Account, template messages,
      or any related review. Approval, suspension, or rejection is controlled by
      the third party. We are not liable for delays, denials, policy enforcement,
      or outages caused by third-party platforms.
    </p>

    <h2>5. AI output disclaimer</h2>
    <p>
      AI-generated replies, summaries, voice responses, and recommendations may
      be inaccurate or incomplete. You should review important communications
      before sending them to customers. The Service is a tool to assist your
      business; it does not replace your professional judgment.
    </p>

    <h2>6. Intellectual property</h2>
    <p>
      We retain rights in the Service, software, branding, and documentation.
      You retain rights in your business content. You grant us a limited license
      to host and process that content solely to operate and improve the Service
      as described in our
      <a href="/privacy">Privacy Policy</a>.
    </p>

    <h2>7. Limitation of liability</h2>
    <p>
      To the fullest extent permitted by law, the Service is provided “as is”
      and “as available,” without warranties of any kind, express or implied.
      We are not liable for indirect, incidental, special, consequential, or
      punitive damages, or for lost profits, lost data, or business interruption,
      arising from your use of the Service or from third-party platform actions
      (including Meta approval decisions). Our aggregate liability for claims
      relating to the Service shall not exceed the fees you paid us for the
      Service in the three (3) months before the claim, or USD $100 if you paid
      no fees.
    </p>

    <h2>8. Termination</h2>
    <p>
      You may stop using the Service at any time. We may suspend or terminate
      access if you violate these Terms, create risk for other users or
      platforms, or if we discontinue the Service. Provisions that by nature
      should survive (including limitation of liability) will survive
      termination.
    </p>

    <h2>9. Privacy</h2>
    <p>
      How we collect and use personal data is described in our
      <a href="/privacy">Privacy Policy</a> at
      <a href="/privacy">/privacy</a>.
    </p>

    <h2>10. Changes</h2>
    <p>
      We may update these Terms from time to time. The “Last updated” date at
      the top will change when we do. Continued use after changes means you
      accept the updated Terms.
    </p>

    <h2>11. Contact</h2>
    <p>
      Questions about these Terms:<br />
      <a href="mailto:info@jeenora.com">info@jeenora.com</a><br />
      <a href="mailto:jeenoraofficial@gmail.com">jeenoraofficial@gmail.com</a>
    </p>

    <hr />
    <footer>
      © Jeenora. Served at api.jeenora.com/terms ·
      <a href="/privacy">Privacy Policy</a>
    </footer>
  </main>
</body>
</html>`;

/** HTML document response for Meta App Review / public terms URL. */
export function termsPage() {
  return new Response(TERMS_HTML, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300'
    }
  });
}

/** Public HTML terms of service for Meta App Review / Studio. */
export const termsRoutes = new Hono()
  .get('/terms', () => termsPage())
  .get('/terms-of-service', (c) => c.redirect('/terms', 302))
  .get('/api/terms', () => termsPage());

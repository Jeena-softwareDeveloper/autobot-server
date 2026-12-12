import { Hono } from 'hono';

const PRIVACY_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Privacy Policy — Jeenora</title>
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
    <h1>Privacy Policy</h1>
    <p class="meta">Jeenora / Jeenora Business Bot · Last updated: December 12, 2026</p>

    <p>
      This Privacy Policy describes how <strong>Jeenora</strong> (“we”, “us”, or “our”)
      collects, uses, and shares information when you use our website, API, and
      WhatsApp / Meta-connected Business Bot (the “Service”).
    </p>

    <h2>1. Information we collect</h2>
    <ul>
      <li><strong>Account data</strong> — name, email, phone, and login credentials you provide when registering or signing in.</li>
      <li><strong>Business data</strong> — business name, profile, settings, leads, workflows, and other content you store in the Service.</li>
      <li><strong>Chat and messaging data</strong> — messages, conversation history, and related metadata exchanged with the AI assistant or via connected channels.</li>
      <li><strong>Meta / WhatsApp connection data</strong> — tokens, page/WABA identifiers, webhook payloads, and related metadata needed to connect and operate Meta Ads, WhatsApp Business, and similar integrations.</li>
      <li><strong>Voice data</strong> — call recordings, transcripts, or audio metadata when you enable AI voice features.</li>
      <li><strong>Technical data</strong> — IP address, device/browser info, timestamps, and logs needed to operate and secure the Service.</li>
    </ul>

    <h2>2. How we use information</h2>
    <ul>
      <li>Provide and improve the AI business assistant, messaging, ads, and voice features.</li>
      <li>Authenticate users, manage workspaces, and deliver product functionality you request.</li>
      <li>Connect and sync with Meta/WhatsApp and other integrations you authorize.</li>
      <li>Send service-related notices (for example, security or account emails).</li>
      <li>Monitor reliability, prevent abuse, and comply with law.</li>
    </ul>
    <p>We do not sell your personal information.</p>

    <h2>3. Third parties</h2>
    <p>We share data only as needed to run the Service, including:</p>
    <ul>
      <li><strong>Meta Platforms</strong> — for WhatsApp Business, Messenger, and Meta Ads integrations you connect.</li>
      <li><strong>Hosting and infrastructure providers</strong> — to store data and run our servers.</li>
      <li><strong>AI / voice providers</strong> — to process chat and voice requests when those features are enabled.</li>
    </ul>
    <p>Those providers process data under their own terms and privacy policies.</p>

    <h2>4. Data retention and deletion</h2>
    <p>
      We retain information for as long as your account is active or as needed to
      provide the Service and meet legal obligations. You may request deletion of
      your account and associated personal data by contacting us at the email
      below. We will respond within a reasonable time, subject to legal retention
      requirements.
    </p>

    <h2>5. Security</h2>
    <p>
      We use reasonable administrative and technical measures to protect your
      information. No method of transmission or storage is completely secure.
    </p>

    <h2>6. Children’s privacy</h2>
    <p>
      The Service is intended for business users and is not directed to children
      under 13 (or the minimum age required in your jurisdiction).
    </p>

    <h2>7. Changes</h2>
    <p>
      We may update this policy from time to time. The “Last updated” date at the
      top will change when we do. Continued use of the Service after changes means
      you accept the updated policy.
    </p>

    <h2>8. Contact</h2>
    <p>
      Questions or deletion requests:<br />
      <a href="mailto:jeenoraofficial@gmail.com">jeenoraofficial@gmail.com</a><br />
      <a href="mailto:info@jeenora.com">info@jeenora.com</a>
    </p>

    <hr />
    <footer>© Jeenora. Served at api.jeenora.com/privacy</footer>
  </main>
</body>
</html>`;

/** HTML document response for Meta App Review / public privacy URL. */
export function privacyPage() {
  return new Response(PRIVACY_HTML, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300'
    }
  });
}

/** Public HTML privacy policy for Meta App Review / Studio. */
export const privacyRoutes = new Hono()
  .get('/privacy', () => privacyPage())
  .get('/privacy-policy', (c) => c.redirect('/privacy', 302))
  .get('/api/privacy', () => privacyPage());

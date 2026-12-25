import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

const app = express();
app.use(express.json());

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Serve static frontend directly from repo root (matches GitHub Pages /(root))
app.use(express.static(__dirname, { index: 'index.html' }));

const PORT = Number(process.env.PORT || 3000);
const PTERO_APP_KEY = process.env.PTERO_APP_KEY || '';
const AD_SECRET = process.env.AD_SECRET || 'change-me';
const ALLOWED_PANELS = (process.env.ALLOWED_PANELS || '')
  .split(',')
  .map((u) => u.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const sessions = new Map(); // token -> { panelUrl, serverInput, count, expiresAt }
const renewals = new Map(); // `${panelUrl}:${serverId}` -> expiresAt

async function pteroFetch(panelUrl, endpoint, method = 'GET') {
  return fetch(`${panelUrl}/api/application${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${PTERO_APP_KEY}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  });
}

app.get('/api/panels', (_req, res) => {
  res.json({ panels: ALLOWED_PANELS });
});

app.post('/api/start', (req, res) => {
  const panelUrl = String(req.body?.panelUrl || '').trim().replace(/\/+$/, '');
  const serverInput = String(req.body?.serverInput || '').trim();

  if (!ALLOWED_PANELS.includes(panelUrl)) {
    return res.status(400).json({ error: 'Panel URL allowlist mein nahi hai' });
  }
  if (!serverInput) {
    return res.status(400).json({ error: 'Server IP ya ID required' });
  }

  const token = crypto.randomUUID();
  sessions.set(token, {
    panelUrl,
    serverInput,
    count: 0,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });

  res.json({ token, count: 0, needed: 20 });
});

app.post('/api/ad-step', async (req, res) => {
  const { token, secret } = req.body || {};
  if (secret !== AD_SECRET) {
    return res.status(403).json({ error: 'Invalid ad proof' });
  }

  const s = sessions.get(token);
  if (!s || Date.now() > s.expiresAt) {
    return res.status(400).json({ error: 'Session expired' });
  }

  s.count = Math.min(20, s.count + 1);
  if (s.count < 20) {
    return res.json({ unlocked: false, count: s.count, needed: 20 });
  }

  const listRes = await pteroFetch(s.panelUrl, '/servers?per_page=100');
  if (!listRes.ok) {
    return res.status(502).json({ error: 'Pterodactyl API unreachable' });
  }

  const payload = await listRes.json();
  const target = payload.data?.find((srv) => {
    const attr = srv.attributes || {};
    return (
      String(attr.id) === s.serverInput ||
      attr.identifier === s.serverInput ||
      attr.name === s.serverInput
    );
  });

  if (!target) {
    return res.status(404).json({ error: 'Server not found on selected panel' });
  }

  const serverId = target.attributes.id;
  if (target.attributes.suspended) {
    await pteroFetch(s.panelUrl, `/servers/${serverId}/unsuspend`, 'POST');
  }

  const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  renewals.set(`${s.panelUrl}:${serverId}`, expiresAt);
  sessions.delete(token);

  res.json({
    unlocked: true,
    panelUrl: s.panelUrl,
    serverId,
    renewedHours: 12,
    expiresAt,
  });
});

app.listen(PORT, () => {
  console.log(`storm-renew listening on :${PORT}`);
});

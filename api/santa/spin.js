import { spin, cleanName } from '../_lib/santa.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'METHOD' });
  const body = typeof req.body === 'string' ? safeJson(req.body) : (req.body || {});
  const name = cleanName(body.name);
  const device = String(body.device || '').slice(0, 80);
  if (!name || !/^[A-Za-z0-9-]{16,80}$/.test(device)) return res.status(400).json({ error: 'BAD_REQUEST' });
  try {
    const r = await spin(name, device);
    if (r.ok) return res.status(200).json({ receiver: r.receiver, again: r.again });
    const status = { UNKNOWN: 404, CLOSED: 409, ALREADY: 409, DEVICE: 409, NOCAND: 500, OTHERPHONE: 409 }[r.error] || 400;
    return res.status(status).json({ error: r.error, usedFor: r.usedFor });
  } catch (e) {
    console.error('santa spin', e);
    return res.status(500).json({ error: 'SERVER' });
  }
}

function safeJson(s) { try { return JSON.parse(s); } catch { return {}; } }

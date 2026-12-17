import { checkAdmin, getStatus, setPeople, resetOne, resetAll, removePerson, cleanName } from '../_lib/santa.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'METHOD' });
  const body = typeof req.body === 'string' ? safeJson(req.body) : (req.body || {});
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress;
  try {
    const auth = await checkAdmin(body.password, ip);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    switch (body.action) {
      case 'status':
        return res.status(200).json(await getStatus());

      case 'setPeople': {
        const seen = new Set();
        const names = [];
        for (const raw of Array.isArray(body.names) ? body.names : []) {
          const n = cleanName(raw);
          const key = n.toLocaleLowerCase();
          if (n && !seen.has(key)) { seen.add(key); names.push(n); }
        }
        if (names.length < 2) return res.status(400).json({ error: 'TOO_FEW' });
        if (names.length > 200) return res.status(400).json({ error: 'TOO_MANY' });
        const r = await setPeople(names, body.force === true);
        return r.ok ? res.status(200).json(r) : res.status(409).json(r);
      }

      case 'resetOne': {
        const r = await resetOne(cleanName(body.name));
        return r.ok ? res.status(200).json(r) : res.status(404).json(r);
      }

      case 'removePerson': {
        const r = await removePerson(cleanName(body.name));
        return r.ok ? res.status(200).json(r) : res.status(404).json(r);
      }

      case 'resetAll':
        return res.status(200).json(await resetAll());

      default:
        return res.status(400).json({ error: 'BAD_ACTION' });
    }
  } catch (e) {
    console.error('santa admin', e);
    return res.status(500).json({ error: 'SERVER' });
  }
}

function safeJson(s) { try { return JSON.parse(s); } catch { return {}; } }

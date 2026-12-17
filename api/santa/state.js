import { getState } from '../_lib/santa.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'METHOD' });
  try {
    return res.status(200).json(await getState());
  } catch (e) {
    console.error('santa state', e);
    return res.status(500).json({ error: 'SERVER' });
  }
}

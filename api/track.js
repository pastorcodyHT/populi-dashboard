import { kv } from '@vercel/kv';

// KV stores: workflow:step:N -> { [appId]: completedAt | null }

function key(step) {
  return `workflow:step:${step}`;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET') {
    const [s4, s5, s6, s7] = await Promise.all([4, 5, 6, 7].map(s => kv.get(key(s))));
    // normalize: old format was array, new format is object
    const norm = v => (!v || Array.isArray(v)) ? {} : v;
    return res.status(200).json({ 4: norm(s4), 5: norm(s5), 6: norm(s6), 7: norm(s7) });
  }

  if (req.method === 'PATCH') {
    const { id, step, done } = req.body || {};
    if (!id || !step) return res.status(400).json({ error: 'id and step required' });
    const map = (await kv.get(key(step))) || {};
    map[id] = done ? new Date().toISOString() : null;
    await kv.set(key(step), map);
    return res.status(200).json({ id, step, completedAt: map[id] });
  }

  return res.status(405).json({ error: 'method not allowed' });
}

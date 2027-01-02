const { getPool, ensureSchema } = require('./db');

module.exports = async (req, res) => {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  const id = req.query.id;
  if (typeof id !== 'string' || !id) return res.status(400).json({ error: 'id required' });

  try {
    await ensureSchema();
    const { rows } = await getPool().query("SELECT data->>'image' AS image FROM products WHERE id = $1", [id]);
    const image = rows[0]?.image;
    const match = typeof image === 'string' && image.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(404).json({ error: 'image not found' });

    res.setHeader('Content-Type', match[1]);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.status(200).send(Buffer.from(match[2], 'base64'));
  } catch (err) {
    console.error('product image api error', err);
    return res.status(500).json({ error: 'database error' });
  }
};

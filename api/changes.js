// Lightweight change-detection endpoint for polling clients.
// GET /api/changes -> { products: <unix ms>, toppings, reviews, orders, settings }
// Clients compare stamps with their cache and only refetch tables that changed.

const { getPool, ensureSchema } = require('./db');

module.exports = async (req, res) => {
  try {
    await ensureSchema();
    const db = getPool();

    const stamp = async (table) => {
      try {
        const col = table === 'orders' ? 'created_at' : 'updated_at';
        // The revision also changes when a non-newest row is deleted. Order
        // status is included because status edits do not alter created_at.
        const status = table === 'orders' ? " || ':' || COALESCE(data->>'status', '')" : '';
        const { rows } = await db.query(
          `SELECT COALESCE(EXTRACT(EPOCH FROM MAX(${col})) * 1000, 0) AS t,
           md5(COALESCE(string_agg(id || ':' || ${col}::text${status}, ',' ORDER BY id), '')) AS revision
           FROM ${table}`
        );
        return { time: Number(rows[0].t) || 0, revision: rows[0].revision };
      } catch (stampErr) {
        console.error(`changes: stamp query failed for ${table}:`, stampErr.message);
        throw stampErr;
      }
    };

    const [products, toppings, reviews, orders] = await Promise.all([
      stamp('products'),
      stamp('toppings'),
      stamp('reviews'),
      stamp('orders')
    ]);

    // Debuggability: surface stamp errors instead of silently reporting 0.
    // (A failed stamp used to return 0 forever, so devices never detected changes.)

    // settings has no updated_at column; version lives inside the JSON
    const { rows: settingsRows } = await db.query("SELECT data FROM settings WHERE id = 'store'");
    const settings = settingsRows.length > 0 && settingsRows[0].data ? settingsRows[0].data.version || 0 : 0;

    return res.status(200).json({
      products: products.time, productsRevision: products.revision,
      toppings: toppings.time, toppingsRevision: toppings.revision,
      reviews: reviews.time, reviewsRevision: reviews.revision,
      orders: orders.time, ordersRevision: orders.revision,
      settings
    });
  } catch (err) {
    console.error('changes api error', err);
    return res.status(500).json({ error: 'database error' });
  }
};

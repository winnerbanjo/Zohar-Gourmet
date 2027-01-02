const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const clientBundle = esbuild.buildSync({
  entryPoints: [path.join(root, 'src/utils/database.js')],
  bundle: true,
  format: 'iife',
  globalName: 'Client',
  platform: 'browser',
  write: false,
}).outputFiles[0].text;

function makeClient(fetch, limit = Infinity, initial = {}) {
  const values = new Map(Object.entries(initial));
  const localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => {
      if (value.length > limit) throw new Error('QuotaExceededError');
      values.set(key, value);
    },
    removeItem: key => values.delete(key),
  };
  const context = { localStorage, fetch, setInterval: () => {}, document: { addEventListener: () => {} }, window: { addEventListener: () => {} } };
  vm.runInNewContext(clientBundle, context);
  return { database: context.Client.database, localStorage };
}

const json = (value, status = 200) => ({ ok: status < 400, status, json: async () => value });
const stamp = { products: 1, toppings: 1, reviews: 1, orders: 1, settings: 1 };

test('a catalog larger than localStorage still reaches the storefront data layer', async () => {
  const live = [{ id: 'remote-product', name: 'Live', image: 'x'.repeat(7000) }];
  const fetch = async path => {
    if (path === '/api/changes') return json(stamp);
    if (path === '/api/products') return json(live);
    if (path === '/api/settings') return json({ openHours: { weekdays: {}, saturday: {} } });
    return json([]);
  };
  const { database, localStorage } = makeClient(fetch, 6000);
  await database.syncNow();
  assert.equal(database.getProducts()[0].id, 'remote-product');
  assert.notEqual(JSON.parse(localStorage.getItem('zohar_products'))[0].id, 'remote-product');
});

test('a rejected product save never appears only on the admin device', async () => {
  const fetch = async (path, options = {}) => {
    if (path === '/api/products' && options.method === 'POST') return json({ error: 'too large' }, 413);
    return json([]);
  };
  const { database } = makeClient(fetch);
  const before = database.getProducts().length;
  await assert.rejects(database.addProduct({ name: 'Not saved' }), /413/);
  assert.equal(database.getProducts().length, before);
});

test('a failed catalog refresh is retried even when its stamp has not changed', async () => {
  let attempts = 0;
  const fetch = async path => {
    if (path === '/api/changes') return json(stamp);
    if (path === '/api/products') {
      attempts += 1;
      if (attempts === 1) return json({}, 500);
      return json([{ id: 'retry-ok' }]);
    }
    if (path === '/api/settings') return json({ openHours: { weekdays: {}, saturday: {} } });
    return json([]);
  };
  const { database } = makeClient(fetch);
  await assert.rejects(database.syncNow(), /500/);
  await database.syncNow();
  assert.equal(attempts, 2);
  assert.equal(database.getProducts()[0].id, 'retry-ok');
});

test('deleting an older product refreshes clients when the newest timestamp is unchanged', async () => {
  let revision = 'before';
  let products = [{ id: 'old' }, { id: 'newest' }];
  const fetch = async path => {
    if (path === '/api/changes') return json({ ...stamp, productsRevision: revision });
    if (path === '/api/products') return json(products);
    if (path === '/api/settings') return json({ openHours: { weekdays: {}, saturday: {} } });
    return json([]);
  };
  const { database } = makeClient(fetch);
  await database.syncNow();
  products = [{ id: 'newest' }];
  revision = 'after';
  await database.syncNow();
  assert.equal(database.getProducts().length, 1);
  assert.equal(database.getProducts()[0].id, 'newest');
});

test('product API sends image URLs in catalog and preserves image on stock/edit updates', async () => {
  const source = fs.readFileSync(path.join(root, 'api/products.js'), 'utf8');
  const queries = [];
  const db = { query: async (sql, params) => {
    queries.push({ sql, params });
    if (sql.startsWith('SELECT')) return { rows: [{ data: { id: 'p1', image: 'data:image/png;base64,AAAA' }, updated_at: new Date('2026-01-01T00:00:00Z') }] };
    return { rows: [] };
  } };
  const module = { exports: {} };
  vm.runInNewContext(source, { module, require: () => ({ getPool: () => db, ensureSchema: async () => {}, isAuthorized: () => true }), console, Date, JSON, encodeURIComponent });
  const respond = () => ({ status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  const get = respond();
  await module.exports({ method: 'GET', query: {} }, get);
  assert.equal(get.body[0].image, '/api/product-image?id=p1&v=1767225600000');
  const put = respond();
  await module.exports({ method: 'PUT', query: { id: 'p1' }, body: { product: { image: get.body[0].image, name: 'Edited' } } }, put);
  assert.equal(put.code, 200);
  assert.equal(JSON.parse(queries.at(-1).params[1]).image, undefined);
});

test('device-only products remain recoverable after cloud data replaces the cache', async () => {
  const cloud = [];
  const old = [{ id: 'prod-old', name: 'Old phone product', image: 'https://example.com/photo.jpg' }];
  const fetch = async (path, options = {}) => {
    if (path === '/api/changes') return json(stamp);
    if (path === '/api/products' && options.method === 'POST') {
      cloud.push(JSON.parse(options.body).product);
      return json({ ok: true });
    }
    if (path === '/api/products') return json(cloud);
    if (path === '/api/settings') return json({ openHours: { weekdays: {}, saturday: {} } });
    return json([]);
  };
  const { database } = makeClient(fetch, Infinity, { zohar_products: JSON.stringify(old) });
  await database.syncNow();
  assert.equal(database.getProducts().length, 0);
  assert.equal((await database.getRecoveryProducts())[0].id, 'prod-old');
  assert.equal(await database.restoreLocalProducts(['prod-old']), 1);
  assert.equal(database.getProducts()[0].id, 'prod-old');
});

test('product image endpoint serves the legacy image bytes', async () => {
  const source = fs.readFileSync(path.join(root, 'api/product-image.js'), 'utf8');
  const module = { exports: {} };
  const db = { query: async () => ({ rows: [{ image: 'data:image/png;base64,YWJj' }] }) };
  vm.runInNewContext(source, { module, require: () => ({ getPool: () => db, ensureSchema: async () => {} }), Buffer, console });
  const response = {
    headers: {}, setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; },
    send(body) { this.body = body; return this; },
    json(body) { this.body = body; return this; },
  };
  await module.exports({ method: 'GET', query: { id: 'p1' } }, response);
  assert.equal(response.code, 200);
  assert.equal(response.headers['Content-Type'], 'image/png');
  assert.equal(response.body.toString(), 'abc');
});

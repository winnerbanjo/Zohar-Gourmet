// Zohar Gourmet data layer — cloud-backed with offline cache.
//
// Architecture:
//   • Cloud (Vercel serverless /api/* + Neon Postgres) is the SINGLE SOURCE OF TRUTH.
//   • localStorage is only an instant-render cache + offline fallback.
//   • Every device polls /api/changes every few seconds and refetches tables
//     whose cloud "stamp" changed — so admin edits on one phone appear on
//     every other phone within seconds.
//   • Mutations write to the cloud first, then update the cache and notify
//     the UI (same-tab listeners + cross-tab storage events still work).

import seed from './seed.json';
import { prepareProductImage } from './productImage';

const INITIAL_PRODUCTS = seed.products;
const INITIAL_TOPPINGS = seed.toppings;
const INITIAL_REVIEWS = seed.reviews;
const DEFAULT_SETTINGS = seed.settings;

const POLL_INTERVAL = 4000;
const ADMIN_KEY_HEADER = 'X-Admin-Key';
const memoryCache = new Map();

// Preserve products that an older version may have saved only on this device.
// Capture them before the first successful cloud refresh replaces localStorage.
let localProductBackup = [];
try {
  localProductBackup = JSON.parse(localStorage.getItem('zohar_products') || '[]').filter((p) =>
    typeof p.id === 'string' && p.id.startsWith('prod-') &&
    typeof p.image === 'string' && !p.image.startsWith('/api/product-image?')
  );
} catch { /* no old catalog */ }

const backupReady = new Promise((resolve) => {
  if (typeof indexedDB === 'undefined') return resolve(localProductBackup);
  try {
    const open = indexedDB.open('zohar-product-backup', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('catalog');
    open.onerror = () => resolve(localProductBackup);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('catalog', 'readwrite');
      const store = tx.objectStore('catalog');
      const get = store.get('products');
      let merged = localProductBackup;
      get.onsuccess = () => {
        const old = Array.isArray(get.result) ? get.result : [];
        merged = [...new Map([...old, ...localProductBackup].map((p) => [p.id, p])).values()];
        store.put(merged, 'products');
      };
      tx.oncomplete = () => { db.close(); resolve(merged); };
      tx.onerror = () => { db.close(); resolve(localProductBackup); };
    };
  } catch { resolve(localProductBackup); }
});

// ---------------------------------------------------------------------------
// Cache helpers (localStorage = fast cache only, never the source of truth)
// ---------------------------------------------------------------------------

function readCache(key, fallback) {
  if (memoryCache.has(key)) return memoryCache.get(key);
  try {
    const raw = localStorage.getItem(`zohar_${key}`);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeCache(key, data) {
  // A catalog with embedded photos can exceed the browser's storage quota.
  // Keep the successful cloud response available to this tab either way.
  memoryCache.set(key, data);
  try {
    localStorage.setItem(`zohar_${key}`, JSON.stringify(data));
  } catch {
    /* storage full (e.g. huge receipt images) — cloud still holds the data */
  }
}

// Seed the cache with defaults so first paint on a brand-new device is never
// empty; the first cloud sync immediately replaces this with live truth.
function seedCache() {
  if (localStorage.getItem('zohar_products') === null) writeCache('products', INITIAL_PRODUCTS);
  if (localStorage.getItem('zohar_toppings') === null) writeCache('toppings', INITIAL_TOPPINGS);
  if (localStorage.getItem('zohar_reviews') === null) writeCache('reviews', INITIAL_REVIEWS);
  if (localStorage.getItem('zohar_settings') === null) writeCache('settings', DEFAULT_SETTINGS);
  if (localStorage.getItem('zohar_orders') === null) writeCache('orders', []);
}
seedCache();

// Old orders could carry huge base64 receipts — never let them bloat the cache
// beyond ~2.5MB (localStorage quota is ~5MB per origin).
function pruneOrdersCache(orders) {
  let total = 0;
  const kept = [];
  for (const o of orders) {
    const size = o.receiptImage ? o.receiptImage.length : 0;
    if (total + size > 2_500_000) {
      kept.push({ ...o, receiptImage: '' }); // keep the order, drop the image
    } else {
      total += size;
      kept.push(o);
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Cloud API helpers
// ---------------------------------------------------------------------------

async function apiGet(path) {
  const res = await fetch(path, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return res.json();
}

async function apiSend(method, path, body, { admin = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers[ADMIN_KEY_HEADER] = 'zohar123';
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Change stamps + subscription (UI live refresh)
// ---------------------------------------------------------------------------

const stamps = { products: null, toppings: null, reviews: null, orders: null, settings: null };
const listeners = new Set();
let syncStarted = false;
let syncPending = null;
let syncStatus = 'connecting';

function notifyListeners() {
  listeners.forEach((fn) => {
    try { fn(); } catch { /* listener error must not break others */ }
  });
}

function notify() {
  notifyListeners();
  // cross-tab: other tabs (and the storage event listener) re-read the cache
  try { localStorage.setItem('zohar_db_sync_time', Date.now().toString()); } catch { /* ignore */ }
}

export const database = {
  getSyncStatus: () => syncStatus,
  // Register a callback fired whenever cloud data changed (this tab's writes,
  // another tab, or another device). Returns an unsubscribe function.
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  // Start background polling so remote changes appear automatically.
  startSync() {
    if (syncStarted) return;
    syncStarted = true;

    const poll = () => database.syncNow().catch(() => {
      if (syncStatus !== 'offline') {
        syncStatus = 'offline';
        notify();
      }
    });
    setInterval(poll, POLL_INTERVAL);
    // Refresh promptly when the user returns to the tab or comes back online
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
    window.addEventListener('online', poll);
    // Cross-tab: another tab wrote to the cache — refresh the UI
    window.addEventListener('storage', (e) => {
      if (!e.key || !e.key.startsWith('zohar_')) return;
      if (e.key !== 'zohar_db_sync_time') {
        const table = e.key.slice('zohar_'.length);
        try { memoryCache.set(table, JSON.parse(e.newValue)); }
        catch { memoryCache.delete(table); }
      }
      notifyListeners();
    });
    poll();
  },

  // One sync pass: compare cloud stamps with local ones, refetch what changed.
  async syncNow() {
    if (syncPending) return syncPending;
    syncPending = (async () => {
      const remote = await apiGet('/api/changes');
      const tables = ['products', 'toppings', 'reviews', 'orders', 'settings'];
      const stampFor = (table) => table === 'settings'
        ? remote.settings || 0
        : `${remote[table] || 0}:${remote[`${table}Revision`] || ''}`;
      const results = await Promise.allSettled(tables.filter((table) =>
        stampFor(table) !== stamps[table]
      ).map(async (table) => {
        await database[`refresh_${table}`]();
        stamps[table] = stampFor(table); // only mark a successful fetch
      }));
      if (results.some((result) => result.status === 'fulfilled')) notify();
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      if (syncStatus !== 'online') {
        syncStatus = 'online';
        notify();
      }
    })().finally(() => { syncPending = null; });
    return syncPending;
  },

  // Mark a table as locally up-to-date after our own successful write, so the
  // poller doesn't immediately re-download what we just uploaded.
  _touch(table) {
    stamps[table] = Date.now() + 5000; // small skew guard vs clock differences
  },

  // ---------------------------------------------------------------------------
  // PRODUCTS
  // ---------------------------------------------------------------------------

  getProducts: () => readCache('products', INITIAL_PRODUCTS),

  async getRecoveryProducts() {
    const [backup, cloud] = await Promise.all([backupReady, apiGet('/api/products')]);
    const liveIds = new Set(cloud.map((p) => p.id));
    return backup.filter((p) => !liveIds.has(p.id));
  },

  async restoreLocalProducts(ids) {
    const wanted = new Set(ids);
    const candidates = await database.getRecoveryProducts();
    let restored = 0;
    for (const candidate of candidates) {
      if (!wanted.has(candidate.id)) continue;
      const product = { ...candidate };
      if (product.image.startsWith('data:image/') && product.image.length > 700_000) {
        const image = await (await fetch(product.image)).blob();
        product.image = await prepareProductImage(image);
      }
      await apiSend('POST', '/api/products', { product }, { admin: true });
      restored += 1;
    }
    if (restored > 0) {
      stamps.products = null;
      await database.refresh_products();
      notify();
    }
    return restored;
  },

  async refresh_products() {
    writeCache('products', await apiGet('/api/products'));
  },

  async toggleProductStock(id) {
    const products = database.getProducts();
    const p = products.find((x) => x.id === id);
    if (!p) return;
    const updated = { ...p, inStock: !p.inStock };
    await apiSend('PUT', `/api/products?id=${encodeURIComponent(id)}`, { product: { inStock: updated.inStock } }, { admin: true });
    writeCache('products', products.map((x) => (x.id === id ? updated : x)));
    notify();
    database._touch('products');
  },

  async updateProduct(updatedProduct) {
    const products = database.getProducts();
    await apiSend('PUT', `/api/products?id=${encodeURIComponent(updatedProduct.id)}`, { product: updatedProduct }, { admin: true });
    writeCache('products', products.map((x) => (x.id === updatedProduct.id ? { ...x, ...updatedProduct } : x)));
    notify();
    database._touch('products');
  },

  async addProduct(productData) {
    const newProduct = { inStock: true, ...productData, id: 'prod-' + Date.now() };
    await apiSend('POST', '/api/products', { product: newProduct }, { admin: true });
    writeCache('products', [...database.getProducts(), newProduct]);
    notify();
    database._touch('products');
    return newProduct;
  },

  async deleteProduct(id) {
    await apiSend('DELETE', `/api/products?id=${encodeURIComponent(id)}`, null, { admin: true });
    writeCache('products', database.getProducts().filter((p) => p.id !== id));
    notify();
    database._touch('products');
  },

  // ---------------------------------------------------------------------------
  // TOPPINGS
  // ---------------------------------------------------------------------------

  getToppings: () => readCache('toppings', INITIAL_TOPPINGS),

  async refresh_toppings() {
    writeCache('toppings', await apiGet('/api/toppings'));
  },

  async toggleToppingStock(id) {
    const toppings = database.getToppings();
    const t = toppings.find((x) => x.id === id);
    if (!t) return;
    const updated = { ...t, inStock: !t.inStock };
    await apiSend('PUT', `/api/toppings?id=${encodeURIComponent(id)}`, { topping: { inStock: updated.inStock } }, { admin: true });
    writeCache('toppings', toppings.map((x) => (x.id === id ? updated : x)));
    notify();
    database._touch('toppings');
  },

  async addTopping(toppingData) {
    const newTopping = {
      id: 'top-' + Date.now(),
      inStock: true,
      price: Number(toppingData.price) || 500,
      name: toppingData.name
    };
    await apiSend('POST', '/api/toppings', { topping: newTopping }, { admin: true });
    writeCache('toppings', [...database.getToppings(), newTopping]);
    notify();
    database._touch('toppings');
    return newTopping;
  },

  async updateTopping(updatedTopping) {
    const toppings = database.getToppings();
    await apiSend('PUT', `/api/toppings?id=${encodeURIComponent(updatedTopping.id)}`, { topping: updatedTopping }, { admin: true });
    writeCache('toppings', toppings.map((t) => (t.id === updatedTopping.id ? { ...t, ...updatedTopping } : t)));
    notify();
    database._touch('toppings');
  },

  async deleteTopping(id) {
    await apiSend('DELETE', `/api/toppings?id=${encodeURIComponent(id)}`, null, { admin: true });
    writeCache('toppings', database.getToppings().filter((t) => t.id !== id));
    notify();
    database._touch('toppings');
  },

  // ---------------------------------------------------------------------------
  // REVIEWS
  // ---------------------------------------------------------------------------

  getReviews: () => readCache('reviews', INITIAL_REVIEWS),

  async refresh_reviews() {
    writeCache('reviews', await apiGet('/api/reviews'));
  },

  async addReview(reviewData) {
    const newReview = {
      id: 'rev-' + Date.now(),
      date: new Date().toISOString().split('T')[0],
      isApproved: true,
      ...reviewData
    };
    await apiSend('POST', '/api/reviews', { review: newReview }, { admin: true });
    writeCache('reviews', [newReview, ...database.getReviews()]);
    notify();
    database._touch('reviews');
    return newReview;
  },

  async toggleReviewApproval(id) {
    const reviews = database.getReviews();
    const r = reviews.find((x) => x.id === id);
    if (!r) return;
    const updated = { ...r, isApproved: !r.isApproved };
    await apiSend('PUT', `/api/reviews?id=${encodeURIComponent(id)}`, { review: { isApproved: updated.isApproved } }, { admin: true });
    writeCache('reviews', reviews.map((x) => (x.id === id ? updated : x)));
    notify();
    database._touch('reviews');
  },

  async deleteReview(id) {
    await apiSend('DELETE', `/api/reviews?id=${encodeURIComponent(id)}`, null, { admin: true });
    writeCache('reviews', database.getReviews().filter((r) => r.id !== id));
    notify();
    database._touch('reviews');
  },

  // ---------------------------------------------------------------------------
  // SETTINGS
  // ---------------------------------------------------------------------------

  getSettings: () => readCache('settings', DEFAULT_SETTINGS),

  async refresh_settings() {
    writeCache('settings', await apiGet('/api/settings'));
  },

  async saveSettings(newSettings) {
    await apiSend('PUT', '/api/settings', { settings: newSettings }, { admin: true });
    writeCache('settings', { ...database.getSettings(), ...newSettings });
    notify();
    database._touch('settings');
  },

  // ---------------------------------------------------------------------------
  // ORDERS
  // ---------------------------------------------------------------------------

  getOrders: () => readCache('orders', []),

  async refresh_orders() {
    writeCache('orders', pruneOrdersCache(await apiGet('/api/orders')));
  },

  async createOrder(orderData) {
    const newOrder = {
      id: 'ZH-' + Math.floor(100000 + Math.random() * 900000),
      status: 'Pending',
      createdAt: new Date().toISOString(),
      ...orderData
    };
    await apiSend('POST', '/api/orders', { order: newOrder });
    writeCache('orders', pruneOrdersCache([newOrder, ...database.getOrders()]));
    notify();
    database._touch('orders');
    return newOrder;
  },

  // Fetch a single order straight from the cloud (order tracker).
  async getOrderById(orderId) {
    try {
      const order = await apiGet(`/api/orders?id=${encodeURIComponent(orderId)}`);
      return order;
    } catch {
      return null;
    }
  },

  async updateOrderStatus(orderId, newStatus) {
    const orders = database.getOrders();
    const target = orders.find((o) => o.id === orderId);
    if (!target) return;
    const updated = { ...target, status: newStatus };
    await apiSend('PUT', `/api/orders?id=${encodeURIComponent(orderId)}`, { order: { status: newStatus } }, { admin: true });
    writeCache('orders', pruneOrdersCache(orders.map((o) => (o.id === orderId ? updated : o))));
    notify();
    database._touch('orders');
  },

  // ---------------------------------------------------------------------------
  // STORE HELPERS (synchronous — computed from cached settings, like before)
  // ---------------------------------------------------------------------------

  isStoreOpen: () => {
    const settings = database.getSettings();
    const now = new Date();
    const day = now.getDay();
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');
    const currentTimeString = `${hours}:${minutes}`;

    if (day >= 1 && day <= 5) {
      const { start, end } = settings.openHours.weekdays;
      return currentTimeString >= start && currentTimeString <= end;
    } else if (day === 6) {
      const { start, end } = settings.openHours.saturday;
      return currentTimeString >= start && currentTimeString <= end;
    }
    return false;
  },

  getHoursDisplay: () => {
    const settings = database.getSettings();
    return {
      weekdays: `Mon - Fri: ${formatTime(settings.openHours.weekdays.start)} - ${formatTime(settings.openHours.weekdays.end)}`,
      saturday: `Saturday: ${formatTime(settings.openHours.saturday.start)} - ${formatTime(settings.openHours.saturday.end)}`,
      sunday: 'Sunday: Closed'
    };
  },

  // ---------------------------------------------------------------------------
  // DANGER ZONE
  // ---------------------------------------------------------------------------

  async clearAllOrders() {
    await apiSend('DELETE', '/api/orders?all=true', null, { admin: true });
    writeCache('orders', []);
    notify();
    database._touch('orders');
  },

  async resetDatabase() {
    await apiSend('POST', '/api/reset', {}, { admin: true });
    localStorage.removeItem('zohar_products');
    localStorage.removeItem('zohar_toppings');
    localStorage.removeItem('zohar_reviews');
    localStorage.removeItem('zohar_orders');
    localStorage.removeItem('zohar_settings');
    seedCache();
    notify();
  },

};

function formatTime(timeString) {
  if (!timeString) return '';
  const [hour, minute] = timeString.split(':');
  const h = parseInt(hour, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const displayHour = h % 12 === 0 ? 12 : h % 12;
  return `${displayHour}:${minute} ${ampm}`;
}

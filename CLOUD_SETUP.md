# Zohar Gourmet cloud sync and rollout

The storefront and admin use the existing Vercel API and Neon PostgreSQL database. Keep the production `DATABASE_URL` connected to the current database; a new database would start with the seed catalog and hide existing products.

## How the fix works

- `/api/products` returns product details and image URLs. `/api/product-image` serves legacy photos stored in Postgres separately, so the catalog JSON fits in browser storage.
- Successful cloud responses remain available in memory even if browser storage is full. Admin changes appear locally only after the API accepts them.
- The client polls `/api/changes` every four seconds and retries failed refreshes. Revisions also detect deleted products and changed order status.
- New uploaded photos are compressed before saving. Admin and storefront show when cloud sync is unavailable.

## Production rollout

1. Run `npm ci`, `npm test`, and `npm run build`.
2. Deploy the GitHub main branch through the existing Vercel project. Do not change `DATABASE_URL` or reset the database.
3. Check `/api/changes`, `/api/products`, and one `/api/product-image?id=...` response on the live site. The product JSON should be small and the image response should be an image.
4. On the original uploader's phone, open the **same browser and same site address** used for old admin uploads. In **Admin → Inventory**, review the banner for products that exist only on that device, then choose **Publish these products to the shared store**. The app backs up those products in IndexedDB before replacing its old cache.
5. Verify on a second device: add one small product, check that it appears, edit it, then delete it. Do not clear the original phone's browser data before recovery is complete.

The `www.houseofzohargourmet.com` and `zohar-gourmet.vercel.app` domains share the API database, but browser storage is separate for each address. Device-only products may exist under one address and not the other.

## Local development

Plain `npm run dev` serves only the Vite frontend; it does not serve `/api/*`. Use `vercel dev` with a development database for a full local setup. Keep development and preview data separate from production when possible.

## Longer-term maintenance

The current image endpoint fixes catalog size without moving existing data. For faster initial page loads and lower database traffic, migrate product images to object storage and store only their URLs in PostgreSQL. Admin authentication also needs server-side credentials; the current shared passcode is present in client code.

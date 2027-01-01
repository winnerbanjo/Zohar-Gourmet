# Product visibility investigation

## What was observed

A read-only check of the deployed `/api/changes` and `/api/products` endpoints on both `www.houseofzohargourmet.com` and `zohar-gourmet.vercel.app` returned the same shared catalog: 20 products. The product response was 27,446,317 bytes (26.17 MiB), including 27,438,730 characters of inline image data. Multiple products had 1.7–2.9 million character images. The database itself was reachable; this was not a case of the two domains reading different databases.

## Why devices disagreed

1. The old client fetched `/api/products`, then attempted to write the full response to `localStorage`. The write silently caught quota errors.
2. The storefront read products only from `localStorage`, not from the successful API response. On a device with insufficient storage, it kept its previous copy or the seeded defaults. The uploader's device could still show its earlier local copy.
3. Admin saves wrote to `localStorage` before the API accepted them. An API failure left a product visible on the uploader's device even though it was never shared.
4. The sync code advanced its change stamp before a refresh succeeded, so a transient failed fetch could suppress retries. The old stamp also used only the newest row timestamp, which missed deletion of an older product.
5. Uploaded photos were stored as data URLs inside product JSON without resizing, making both requests and catalog responses unnecessarily large. The admin's “Cloud Sync Active” badge did not check connectivity.

## Changes in this workspace

- Keep successful cloud data in memory even if `localStorage` is full, and save local display changes only after successful API writes.
- Serve embedded product photos through `/api/product-image`; keep `/api/products` compact. Compress new admin photo uploads.
- Retry failed table refreshes and compare revisions that also detect deletions.
- Show actual cloud connection status in admin and an offline warning on the storefront.
- Back up possible device-only products in IndexedDB before cloud sync replaces the old cache. Admin Inventory offers a reviewable action to publish only those missing from the cloud.

## Verification and rollout

`npm test` covers oversized catalogs, rejected saves, refresh retries, deletion detection, photo URLs, image serving, and local product recovery. `npm run build` succeeds. The repository's existing full lint run has unrelated errors in React components; the changed API and utility files lint cleanly.

These changes are local until deployed. After deployment, open the original uploader's **same browser and same site address**, review the recovery banner in Admin → Inventory, and publish any missing products. Then verify a small new product appears on a second device. Do not clear the uploader's browser data before that check.

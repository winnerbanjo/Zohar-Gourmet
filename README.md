# Zohar Gourmet

React storefront and admin panel backed by Vercel API routes and a shared PostgreSQL database.

## Run and verify

```sh
npm ci
npm test
npm run build
```

Plain `npm run dev` serves the frontend only. Use `vercel dev` with a development `DATABASE_URL` for local API routes. See [CLOUD_SETUP.md](CLOUD_SETUP.md) for deployment and data recovery steps.

## Product sync

The cloud catalog is authoritative. Browser storage is an optional offline cache; successful responses also remain in memory when the cache is full. Product photos stored as data URLs are served through `/api/product-image`, keeping `/api/products` small. Admin uploads are resized before submission. A save changes the local display only after the server accepts it.

The admin inventory page offers a recovery action for products from the same device that were never saved to the cloud. Review that list before publishing it. Use the same browser and website address that the original uploader used.

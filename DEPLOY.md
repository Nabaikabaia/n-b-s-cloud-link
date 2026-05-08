# Deploying to Cloudflare Workers

This project runs as a single Cloudflare Worker that:
1. Serves the built SPA (`dist/`) via Workers Static Assets.
2. Intercepts single-segment paths (e.g. `nabees.online/abc123.png`) and
   streams the file from Supabase Storage **through** the Worker — the
   Supabase URL is never exposed to the client.

## One-time setup

```bash
# Install Wrangler if you don't have it
npm install -g wrangler

# Log in to Cloudflare
wrangler login
```

## Deploy

```bash
# Build the SPA, then deploy the Worker + assets in one go
npm run build
npx wrangler deploy
```

That's it. First deploy gives you a `*.workers.dev` URL to test.

## Connect your custom domain

1. In Cloudflare Dashboard → **Workers & Pages → nabees-uploader → Settings → Domains & Routes**
2. Click **Add → Custom Domain**, enter `nabees.online` and `www.nabees.online`
3. Cloudflare auto-creates the DNS records (since the domain is on your CF account)

Or uncomment the `[[routes]]` blocks in `wrangler.toml` and redeploy.

## How it works

- `worker/index.js` — Worker entry point (routing + file proxy)
- Reserved paths (`/admin`, `/api-docs`, hashed assets, etc.) → SPA
- Single-segment paths → looked up in Supabase via REST, then bytes are
  fetched from Supabase Storage and streamed back with proper headers
  (`Content-Disposition: inline` for media, `attachment` for downloads)
- Cloudflare edge cache stores file responses for 1 year (immutable),
  so repeat downloads never hit Supabase = massive bandwidth savings
- Range requests are forwarded → video/audio scrubbing works natively

## Removing other deployment configs (optional)

Once you're fully on Workers, you can delete:
- `vercel.json`
- `render.yaml`
- `public/_headers`, `public/_redirects` (Netlify-style, unused on CF Workers)

# Self-Hosting Mycelium on Cloudflare

Mycelium deploys as a single Cloudflare Worker (Workers Static Assets + D1 + Durable Objects with SQLite + WebSocket Hibernation).

## 1. Prerequisites
- Cloudflare account with Workers Paid plan (for SQLite Durable Objects)
- Node.js 22+

## 2. Create D1 Database & Apply Migrations

```bash
git clone https://github.com/srikanthsrnvs/mycelium.git
cd mycelium
npm install

cd apps/server
npx wrangler login
npx wrangler d1 create mycelium-db
```

Use a separate Cloudflare account or choose unique Worker and database names. Replace the production database ID with your new `database_id` in `apps/server/wrangler.jsonc`. Set `APP_DOMAIN` and the only route to your own hostname.

```jsonc
"routes": [
  { "pattern": "mycelium.example.com", "custom_domain": true }
]
```

Apply the SQLite migrations remotely:

```bash
npx wrangler d1 migrations apply mycelium-db --remote
```

## 3. Build & Deploy

```bash
cd ../..
npm run build
npm run deploy
```

Verify health:

```bash
curl -s https://mycelium.example.com/health
```

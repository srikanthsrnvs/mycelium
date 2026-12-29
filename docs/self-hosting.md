# Self-hosting

Mycelium deploys as a single Cloudflare Worker (Workers Static Assets + D1 + Durable Objects with SQLite + WebSocket Hibernation).

## Prerequisites
- Cloudflare account with Workers Paid plan (for SQLite Durable Objects)
- Node.js 22+

## Create a database

```bash
git clone https://github.com/srikanthsrnvs/mycelium.git
cd mycelium
npm ci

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

## Build and deploy

```bash
cd ../..
npm run build
npm run deploy
```

Check the service on your hostname.

```bash
curl -s https://mycelium.example.com/health
```

## Configure clients

Set an explicit server URL on a new home for your host. The public launcher, invitation templates, and installation script target the official service and repository. Update those URLs and the production route in a fork before inviting others. Keep existing wallets tied to their original server.

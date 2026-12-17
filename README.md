# Router Support Relay Server

Self-hosted WebSocket tunnel and wildcard-subdomain reverse proxy for Remote Router Support.

## Requirements

- Node.js 20+
- npm
- A DNS setup for the relay host and wildcard support subdomain

## Setup

```bash
cp .env.example .env
# Edit .env and replace both secret values with long random secrets.
npm install
npm run build
npm start
```

The service listens on `PORT` (default `8080`). Configure `BASE_DOMAIN` and `RELAY_PUBLIC_URL` for the public deployment. Never commit `.env` or real credentials.

## Development

```bash
npm run dev
```

## Mock device test

```bash
npm run test:mock
```

## Docker

```bash
docker build -t router-support-relay .
docker run --env-file .env -p 8080:8080 router-support-relay
```

## API and tunnel overview

- REST endpoints are mounted under `/api/v1` for the PHPNuxBill plugin.
- Devices connect through the WebSocket tunnel endpoint.
- Wildcard hostnames route HTTP requests through active support sessions.
- `/join?code=XXXXXX` provides the customer deep-link landing page.

## Android App Links and automatic app opening

The `/join?code=XXXXXX` page attempts to open the Android app automatically through the `routersupport://` scheme and keeps a manual fallback button if the browser blocks custom schemes. For verified HTTPS Android App Links, set `ANDROID_APP_SHA256_FINGERPRINT` in `.env`; the relay serves `/.well-known/assetlinks.json`. The Android manifest must use the deployed support domain and the matching release certificate SHA-256 fingerprint.

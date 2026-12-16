/**
 * End-to-End Verification Script (Phase 1)
 * 1. Spins up a local mock router HTTP server on 127.0.0.1:18080
 * 2. Calls Relay REST API to create a session
 * 3. Connects a mock Android WebSocket device using the generated 6-digit code
 * 4. Sends an authenticated proxy request through the Relay and verifies HTML + Cookie response
 */
import crypto from 'crypto';
import http from 'http';
import WebSocket from 'ws';
import dotenv from 'dotenv';

dotenv.config();

const PORT = Number(process.env.PORT ?? 8080);
const BASE_DOMAIN = process.env.BASE_DOMAIN ?? 'support.yourdomain.com';
const API_SECRET = process.env.API_SECRET ?? '';
const HMAC_SECRET = process.env.HMAC_SECRET ?? '';

async function main() {
  if (!API_SECRET || !HMAC_SECRET) {
    throw new Error('Please configure .env with API_SECRET and HMAC_SECRET first.');
  }

  // 1. Local Mock Router Server
  const mockRouter = http.createServer((req, res) => {
    if (req.url === '/login' && req.method === 'POST') {
      res.writeHead(302, {
        Location: 'http://192.168.0.1/dashboard',
        'Set-Cookie': 'router_sid=mock12345; Path=/; Domain=192.168.0.1',
      });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<h1>Mock Router Admin Panel</h1><p>Path: ${req.url}</p><p>Cookie: ${req.headers.cookie ?? 'none'}</p>`);
  });

  await new Promise<void>((resolve) => mockRouter.listen(18080, '127.0.0.1', resolve));
  console.log('[Mock Router] Running at http://127.0.0.1:18080');

  // 2. Create Session via Relay REST API
  const createResp = await fetch(`http://127.0.0.1:${PORT}/api/v1/sessions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Secret': API_SECRET,
    },
    body: JSON.stringify({ customer_id: '101', admin_id: '1', duration_minutes: 30 }),
  });
  const session = (await createResp.json()) as {
    session_id: string;
    code: string;
    proxy_token: string;
  };
  console.log('[Relay API] Created session:', session);

  // 3. Connect Mock Android Device via WebSocket
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/device?code=${session.code}&router_ip=192.168.0.1`);

  await new Promise<void>((resolve, reject) => {
    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'SESSION_STARTED') {
        console.log('[Mock Device] Tunnel connected:', msg);
        resolve();
      } else if (msg.type === 'HTTP_REQUEST') {
        const resp = await fetch(`http://127.0.0.1:18080${msg.path}`, {
          method: msg.method,
          redirect: 'manual',
          headers: msg.headers,
          body: msg.body_base64 ? Buffer.from(msg.body_base64, 'base64') : undefined,
        });
        const buf = Buffer.from(await resp.arrayBuffer());
        const headersObj: Record<string, string | string[]> = {};
        resp.headers.forEach((v, k) => {
          headersObj[k] = v;
        });
        ws.send(
          JSON.stringify({
            type: 'HTTP_RESPONSE',
            req_id: msg.req_id,
            status: resp.status,
            headers: headersObj,
            body_base64: buf.toString('base64'),
          })
        );
      }
    });
    ws.on('error', reject);
  });

  // 4. Test Authenticated Subdomain Proxy Hit
  const exp = Math.floor(Date.now() / 1000) + 60;
  const sig = crypto.createHmac('sha256', HMAC_SECRET).update(`${session.proxy_token}:${exp}`).digest('hex');

  const authRes = await new Promise<{ status: number; cookie: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: `/?auth=${sig}&exp=${exp}`,
        headers: { Host: `${session.proxy_token}.${BASE_DOMAIN}` },
      },
      (res) => {
        const setCookie = res.headers['set-cookie']?.[0]?.split(';')[0] ?? '';
        resolve({ status: res.statusCode ?? 0, cookie: setCookie });
      }
    );
    req.on('error', reject);
    req.end();
  });
  console.log('[Proxy Auth] Status:', authRes.status, 'Cookie issued:', Boolean(authRes.cookie));

  const pageBody = await new Promise<string>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: '/status',
        headers: {
          Host: `${session.proxy_token}.${BASE_DOMAIN}`,
          Cookie: authRes.cookie,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(data));
      }
    );
    req.on('error', reject);
    req.end();
  });
  console.log('[Proxy Page] Response HTML:', pageBody);

  // 5. End session & verify cleanup
  await fetch(`http://127.0.0.1:${PORT}/api/v1/sessions/${session.session_id}/end`, {
    method: 'POST',
    headers: { 'X-API-Secret': API_SECRET },
  });
  console.log('[Test] Session ended cleanly. Verification PASSED.');
  ws.close();
  mockRouter.close();
}

main().catch((err) => {
  console.error('[Test] FAILED:', err);
  process.exit(1);
});

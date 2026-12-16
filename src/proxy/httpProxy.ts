import crypto from 'crypto';
import type { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config';
import { sessionStore } from '../store/sessionStore';
import type { HttpRequestMessage, HttpResponseMessage } from '../types';

const AUTH_COOKIE_NAME = '__rs_auth';
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

function signToken(proxyToken: string, exp: string): string {
  return crypto
    .createHmac('sha256', config.HMAC_SECRET)
    .update(`${proxyToken}:${exp}`)
    .digest('hex');
}

function verifySignature(proxyToken: string, exp: string, sig: string): boolean {
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || Date.now() > expNum * 1000) {
    return false;
  }
  const expected = signToken(proxyToken, exp);
  const bufA = Buffer.from(sig);
  const bufB = Buffer.from(expected);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      result[k] = v;
    }
  }
  return result;
}

function stripAuthCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const filtered = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c.length > 0 && !c.startsWith(`${AUTH_COOKIE_NAME}=`));
  return filtered.length > 0 ? filtered.join('; ') : undefined;
}

export function extractProxyToken(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const host = hostHeader.split(':')[0].toLowerCase();
  const suffix = `.${config.BASE_DOMAIN.toLowerCase()}`;
  if (!host.endsWith(suffix)) return null;
  const sub = host.slice(0, -suffix.length);
  if (!/^[a-f0-9]{16}$/.test(sub)) return null;
  return sub;
}

export async function handleSubdomainProxy(req: Request, res: Response, proxyToken: string): Promise<void> {
  const session = sessionStore.getByProxyToken(proxyToken);
  if (!session || session.status !== 'CONNECTED' || !session.ws || !session.router_ip) {
    res.status(410).send(
      '<html><body style="font-family:sans-serif;text-align:center;padding:40px;"><h2>Support Session Ended</h2><p>This remote router session is no longer active.</p></body></html>'
    );
    return;
  }

  // 1. Authentication Gate (Query HMAC -> Set HttpOnly Cookie -> Redirect to /)
  const authQuery = typeof req.query.auth === 'string' ? req.query.auth : '';
  const expQuery = typeof req.query.exp === 'string' ? req.query.exp : '';

  if (authQuery && expQuery) {
    if (!verifySignature(proxyToken, expQuery, authQuery)) {
      res.status(403).send('Invalid or expired authorization signature.');
      return;
    }
    const cookieExp = Math.floor((session.session_expires_at?.getTime() ?? Date.now() + 1800000) / 1000);
    const cookieSig = signToken(proxyToken, String(cookieExp));
    const cookieVal = `${cookieExp}.${cookieSig}`;
    const isSecure = req.secure || req.header('x-forwarded-proto') === 'https';
    res.setHeader(
      'Set-Cookie',
      `${AUTH_COOKIE_NAME}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}`
    );
    res.redirect(302, '/');
    return;
  }

  const cookies = parseCookies(req.headers.cookie);
  const authCookie = cookies[AUTH_COOKIE_NAME];
  if (!authCookie) {
    res.status(403).send('Forbidden: Please open this router session from your PHPNuxBill dashboard.');
    return;
  }
  const [cExp, cSig] = authCookie.split('.');
  if (!cExp || !cSig || !verifySignature(proxyToken, cExp, cSig)) {
    res.status(403).send('Forbidden: Session authorization expired.');
    return;
  }

  // 2. Collect raw request body
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > config.MAX_BODY_SIZE_BYTES) {
        res.status(413).send('Payload Too Large');
        return;
      }
      chunks.push(buf);
    }
  } catch {
    res.status(400).send('Failed to read request body');
    return;
  }

  const rawBody = Buffer.concat(chunks);
  const proxyOrigin = `https://${proxyToken}.${config.BASE_DOMAIN}`;
  const routerOrigin = `http://${session.router_ip}`;

  // 3. Build rewritten outbound headers
  const outboundHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (!value) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'accept-encoding') continue;

    const strVal = Array.isArray(value) ? value.join(', ') : value;
    if (lower === 'host') {
      outboundHeaders['host'] = session.router_ip;
    } else if (lower === 'origin') {
      outboundHeaders['origin'] = strVal.replace(proxyOrigin, routerOrigin);
    } else if (lower === 'referer') {
      outboundHeaders['referer'] = strVal.replace(proxyOrigin, routerOrigin);
    } else if (lower === 'cookie') {
      const cleaned = stripAuthCookie(strVal);
      if (cleaned) outboundHeaders['cookie'] = cleaned;
    } else {
      outboundHeaders[lower] = strVal;
    }
  }
  outboundHeaders['host'] = session.router_ip;

  // 4. Send HTTP_REQUEST over WebSocket tunnel
  const reqId = uuidv4();
  const payload: HttpRequestMessage = {
    type: 'HTTP_REQUEST',
    req_id: reqId,
    method: req.method,
    path: req.originalUrl || '/',
    headers: outboundHeaders,
    body_base64: rawBody.length > 0 ? rawBody.toString('base64') : '',
  };

  let deviceResponse: HttpResponseMessage;
  try {
    deviceResponse = await new Promise<HttpResponseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        sessionStore.popPendingRequest(reqId);
        reject(new Error('TIMEOUT'));
      }, config.PROXY_REQUEST_TIMEOUT_MS);

      sessionStore.registerPendingRequest(reqId, { resolve, reject, timer });

      if (!session.ws || session.ws.readyState !== 1) {
        sessionStore.popPendingRequest(reqId);
        reject(new Error('TUNNEL_CLOSED'));
        return;
      }
      session.ws.send(JSON.stringify(payload));
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Proxy Error';
    if (msg === 'TIMEOUT') {
      res.status(504).send('504 Gateway Timeout: Customer phone did not respond in time.');
    } else {
      res.status(502).send(`502 Bad Gateway: ${msg}`);
    }
    return;
  }

  // 5. Rewrite inbound response headers & return to technician browser
  res.status(deviceResponse.status || 200);
  for (const [key, value] of Object.entries(deviceResponse.headers ?? {})) {
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'x-frame-options' ||
      lower === 'content-security-policy'
    ) {
      continue;
    }

    if (lower === 'location') {
      const loc = Array.isArray(value) ? value[0] : value;
      const rewritten = loc.replace(routerOrigin, proxyOrigin);
      res.setHeader('Location', rewritten);
    } else if (lower === 'set-cookie') {
      const list = Array.isArray(value) ? value : [value];
      const rewrittenCookies = list.map((c) =>
        c
          .replace(/;\s*Domain=[^;]+/gi, '')
          .replace(/;\s*SameSite=Strict/gi, '; SameSite=Lax')
      );
      res.setHeader('Set-Cookie', rewrittenCookies);
    } else {
      res.setHeader(key, value);
    }
  }

  const respBody = deviceResponse.body_base64
    ? Buffer.from(deviceResponse.body_base64, 'base64')
    : Buffer.alloc(0);
  res.send(respBody);
}

import http from 'http';
import express, { type Request, type Response } from 'express';
import { config } from './config';
import { extractProxyToken, handleSubdomainProxy } from './proxy/httpProxy';
import { buildApiRouter } from './routes/api';
import { attachTunnelWebSocketServer } from './ws/tunnelServer';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Route wildcard subdomain proxy traffic BEFORE JSON body parsing
app.use((req: Request, res: Response, next) => {
  const token = extractProxyToken(req.headers.host);
  if (token) {
    void handleSubdomainProxy(req, res, token);
    return;
  }
  next();
});

app.use(express.json({ limit: '1mb' }));

// Internal REST API for PHPNuxBill plugin
app.use('/api/v1', buildApiRouter());

// Deep link fallback page for customers opening https://support.yourdomain.com/join?code=XXXXXX
app.get('/join', (req: Request, res: Response) => {
  const code = typeof req.query.code === 'string' ? req.query.code.replace(/[^0-9]/g, '') : '';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Remote Router Support</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #fff; border-radius: 16px; box-shadow: 0 10px 25px rgba(15,23,42,0.08); max-width: 400px; width: 100%; padding: 32px; text-align: center; }
    .code { font-size: 36px; font-weight: 700; letter-spacing: 6px; color: #2563eb; background: #eff6ff; padding: 14px; border-radius: 12px; margin: 20px 0; }
    .btn { display: inline-block; width: 100%; box-sizing: border-box; background: #2563eb; color: #fff; text-decoration: none; font-weight: 600; padding: 14px; border-radius: 10px; margin-top: 12px; }
    p { color: #475569; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Remote Router Support</h2>
    <p>Open the Router Support app on your Android phone and enter this 6-digit support code:</p>
    <div class="code">${code || '------'}</div>
    <a class="btn" href="routersupport://join?code=${code}">Open Support App</a>
  </div>
</body>
</html>`);
});

app.get('/', (_req: Request, res: Response) => {
  res.json({ service: 'Remote Router Support Relay Server', status: 'running' });
});

const server = http.createServer(app);
attachTunnelWebSocketServer(server);

server.listen(config.PORT, () => {
  console.log(`[Relay Server] Listening on port ${config.PORT}`);
  console.log(`[Relay Server] Wildcard Proxy Base Domain: *.${config.BASE_DOMAIN}`);
});

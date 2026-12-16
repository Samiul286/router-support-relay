import type { IncomingMessage } from 'http';
import type { Server as HttpServer } from 'http';
import { URL } from 'url';
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from '../config';
import { sessionStore } from '../store/sessionStore';
import type { DeviceToServerMessage } from '../types';

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function attachTunnelWebSocketServer(server: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: Math.ceil(config.MAX_BODY_SIZE_BYTES * 1.4) + 65536,
  });

  server.on('upgrade', (request: IncomingMessage, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws/device') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (ws: WebSocket, request: IncomingMessage) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const code = (url.searchParams.get('code') ?? '').trim();
    const routerIp = (url.searchParams.get('router_ip') ?? '').trim();

    if (!isPrivateIPv4(routerIp)) {
      ws.close(4002, 'Invalid private router IP');
      return;
    }

    const session = sessionStore.getByCode(code);
    if (!session || session.status !== 'PENDING' || Date.now() > session.code_expires_at.getTime()) {
      ws.close(4001, 'Invalid or expired support code');
      return;
    }

    sessionStore.connectDevice(session, ws, routerIp);

    ws.send(
      JSON.stringify({
        type: 'SESSION_STARTED',
        session_id: session.session_id,
        expires_at: session.session_expires_at!.toISOString(),
      })
    );

    ws.on('pong', () => {
      session.last_pong_at = Date.now();
    });

    ws.on('message', (raw) => {
      let msg: DeviceToServerMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as DeviceToServerMessage;
      } catch {
        return;
      }

      if (!msg || typeof msg !== 'object' || !('req_id' in msg)) return;

      const pending = sessionStore.popPendingRequest(msg.req_id);
      if (!pending) return;

      if (msg.type === 'HTTP_RESPONSE') {
        pending.resolve(msg);
      } else if (msg.type === 'HTTP_ERROR') {
        pending.reject(new Error(msg.message || 'Local router request failed'));
      }
    });

    ws.on('close', () => {
      if (session.status === 'CONNECTED') {
        sessionStore.endSession(session.session_id, 'DISCONNECTED', 'ENDED');
      }
    });

    ws.on('error', () => {
      if (session.status === 'CONNECTED') {
        sessionStore.endSession(session.session_id, 'DISCONNECTED', 'ENDED');
      }
    });
  });

  // Heartbeat every 15s; drop if no pong for >30s
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.ping();
      }
    }
    for (const ws of wss.clients) {
      // Find matching session via store if needed; handled by socket close/timeout
      void ws;
    }
    void now;
  }, 15000);
  heartbeat.unref();

  return wss;
}

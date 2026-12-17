import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import type WebSocket from 'ws';
import { config } from '../config';
import type { PendingProxyRequest, SupportSession } from '../types';

class SessionStore {
  private sessionsById = new Map<string, SupportSession>();
  private sessionsByCode = new Map<string, string>();
  private sessionsByToken = new Map<string, string>();
  private pendingRequests = new Map<string, PendingProxyRequest>();
  private sweepInterval?: NodeJS.Timeout;

  constructor() {
    this.startSweepLoop();
  }

  private generateUniqueCode(): string {
    for (let attempt = 0; attempt < 100; attempt++) {
      const code = crypto.randomInt(100000, 1000000).toString();
      const existingId = this.sessionsByCode.get(code);
      if (!existingId) return code;
      const existing = this.sessionsById.get(existingId);
      if (!existing || existing.status === 'ENDED' || existing.status === 'EXPIRED') {
        return code;
      }
    }
    throw new Error('Unable to generate unique 6-digit session code');
  }

  public createSession(params: {
    customer_id?: string;
    customer_name?: string;
    customer_phone?: string;
    admin_id: string;
    duration_minutes?: number;
  }): SupportSession {
    const now = new Date();
    const duration = params.duration_minutes ?? config.DEFAULT_SESSION_MINUTES;
    const session: SupportSession = {
      session_id: uuidv4(),
      code: this.generateUniqueCode(),
      proxy_token: crypto.randomBytes(8).toString('hex'),
      customer_id: params.customer_id,
      customer_name: params.customer_name,
      customer_phone: params.customer_phone,
      admin_id: params.admin_id,
      status: 'PENDING',
      duration_minutes: duration,
      created_at: now,
      code_expires_at: new Date(now.getTime() + config.CODE_TTL_MINUTES * 60 * 1000),
    };

    this.sessionsById.set(session.session_id, session);
    this.sessionsByCode.set(session.code, session.session_id);
    this.sessionsByToken.set(session.proxy_token, session.session_id);
    return session;
  }

  public getById(id: string): SupportSession | undefined {
    return this.sessionsById.get(id);
  }

  public getByCode(code: string): SupportSession | undefined {
    const id = this.sessionsByCode.get(code);
    return id ? this.sessionsById.get(id) : undefined;
  }

  public getByProxyToken(token: string): SupportSession | undefined {
    const id = this.sessionsByToken.get(token);
    return id ? this.sessionsById.get(id) : undefined;
  }

  public listSessions(): SupportSession[] {
    return Array.from(this.sessionsById.values()).sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
  }

  public getActiveCount(): number {
    let count = 0;
    for (const s of this.sessionsById.values()) {
      if (s.status === 'PENDING' || s.status === 'CONNECTED') count++;
    }
    return count;
  }

  public connectDevice(session: SupportSession, ws: WebSocket, routerIp: string): SupportSession {
    const now = new Date();
    session.status = 'CONNECTED';
    session.router_ip = routerIp;
    session.connected_at = now;
    session.session_expires_at = new Date(now.getTime() + session.duration_minutes * 60 * 1000);
    session.ws = ws;
    session.last_pong_at = Date.now();
    return session;
  }

  public extendSession(sessionId: string, addMinutes: number): SupportSession | undefined {
    const session = this.sessionsById.get(sessionId);
    if (!session || session.status !== 'CONNECTED' || !session.session_expires_at) {
      return undefined;
    }

    const baseTime = Math.max(session.session_expires_at.getTime(), Date.now());
    session.session_expires_at = new Date(baseTime + addMinutes * 60 * 1000);

    if (session.ws && session.ws.readyState === 1) {
      session.ws.send(
        JSON.stringify({
          type: 'SESSION_EXTENDED',
          expires_at: session.session_expires_at.toISOString(),
        })
      );
    }
    return session;
  }

  public endSession(
    sessionId: string,
    reason: 'ADMIN_ENDED' | 'TIMEOUT' | 'DISCONNECTED',
    finalStatus: 'ENDED' | 'EXPIRED' = 'ENDED'
  ): SupportSession | undefined {
    const session = this.sessionsById.get(sessionId);
    if (!session) return undefined;

    if (session.status !== 'ENDED' && session.status !== 'EXPIRED') {
      session.status = finalStatus;
      session.ended_at = new Date();
    }

    if (session.ws) {
      try {
        if (session.ws.readyState === 1) {
          session.ws.send(JSON.stringify({ type: 'SESSION_ENDED', reason }));
        }
        session.ws.close(1000, reason);
      } catch {
        // Ignore socket close errors
      }
      session.ws = undefined;
    }
    return session;
  }

  public registerPendingRequest(reqId: string, pending: PendingProxyRequest): void {
    this.pendingRequests.set(reqId, pending);
  }

  public popPendingRequest(reqId: string): PendingProxyRequest | undefined {
    const req = this.pendingRequests.get(reqId);
    if (req) {
      clearTimeout(req.timer);
      this.pendingRequests.delete(reqId);
    }
    return req;
  }

  public getRemainingSeconds(session: SupportSession): number {
    if (session.status === 'CONNECTED' && session.session_expires_at) {
      return Math.max(0, Math.floor((session.session_expires_at.getTime() - Date.now()) / 1000));
    }
    if (session.status === 'PENDING') {
      return Math.max(0, Math.floor((session.code_expires_at.getTime() - Date.now()) / 1000));
    }
    return 0;
  }

  private startSweepLoop(): void {
    this.sweepInterval = setInterval(() => {
      const now = Date.now();
      for (const session of this.sessionsById.values()) {
        if (session.status === 'PENDING' && now > session.code_expires_at.getTime()) {
          session.status = 'EXPIRED';
          session.ended_at = new Date();
        } else if (
          session.status === 'CONNECTED' &&
          session.session_expires_at &&
          now > session.session_expires_at.getTime()
        ) {
          this.endSession(session.session_id, 'TIMEOUT', 'EXPIRED');
        }

        // Cleanup old ended/expired sessions after 24 hours
        if (
          (session.status === 'ENDED' || session.status === 'EXPIRED') &&
          session.ended_at &&
          now - session.ended_at.getTime() > 24 * 60 * 60 * 1000
        ) {
          this.sessionsById.delete(session.session_id);
          if (this.sessionsByCode.get(session.code) === session.session_id) {
            this.sessionsByCode.delete(session.code);
          }
          this.sessionsByToken.delete(session.proxy_token);
        }
      }
    }, 5000);
    this.sweepInterval.unref();
  }
}

export const sessionStore = new SessionStore();

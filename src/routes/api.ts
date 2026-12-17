import crypto from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { config } from '../config';
import { sessionStore } from '../store/sessionStore';

const startedAt = Date.now();

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireApiSecret(req: Request, res: Response, next: NextFunction): void {
  const provided = req.header('X-API-Secret') ?? '';
  if (!provided || !safeCompare(provided, config.API_SECRET)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

const createSessionSchema = z.object({
  customer_id: z.union([z.string(), z.number()]).transform(String).nullable().optional().transform((value) => value ?? undefined),
  customer_name: z.string().trim().min(1).max(128).optional(),
  customer_phone: z.string().trim().max(32).nullable().optional().transform((value) => value || undefined),
  admin_id: z.union([z.string(), z.number()]).transform(String),
  duration_minutes: z.coerce.number().int().min(5).max(180).optional(),
});

const extendSessionSchema = z.object({
  add_minutes: z.coerce.number().int().min(5).max(120).default(15),
});

export function buildApiRouter(): Router {
  const router = Router();
  router.use(requireApiSecret);

  router.get('/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      active_sessions: sessionStore.getActiveCount(),
      uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    });
  });

  router.get('/sessions', (_req: Request, res: Response) => {
    res.json({
      sessions: sessionStore.listSessions().map((session) => ({
        session_id: session.session_id,
        code: session.code,
        status: session.status,
        customer_id: session.customer_id ?? null,
        customer_name: session.customer_name ?? null,
        customer_phone: session.customer_phone ?? null,
        admin_id: session.admin_id,
        router_ip: session.router_ip ?? null,
        proxy_url: `https://${session.proxy_token}.${config.BASE_DOMAIN}`,
        join_url: `https://${config.BASE_DOMAIN}/join?code=${session.code}`,
        created_at: session.created_at.toISOString(),
        connected_at: session.connected_at?.toISOString() ?? null,
        session_expires_at: session.session_expires_at?.toISOString() ?? null,
        ended_at: session.ended_at?.toISOString() ?? null,
        remaining_seconds: sessionStore.getRemainingSeconds(session),
      })),
    });
  });

  router.post('/sessions', (req: Request, res: Response) => {
    const parsed = createSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
      return;
    }

    const session = sessionStore.createSession(parsed.data);
    const proxyUrl = `https://${session.proxy_token}.${config.BASE_DOMAIN}`;
    const joinUrl = `https://${config.BASE_DOMAIN}/join?code=${session.code}`;

    res.status(201).json({
      session_id: session.session_id,
      code: session.code,
      proxy_token: session.proxy_token,
      proxy_url: proxyUrl,
      join_url: joinUrl,
      customer_name: session.customer_name ?? null,
      customer_phone: session.customer_phone ?? null,
      code_expires_at: session.code_expires_at.toISOString(),
    });
  });

  router.get('/sessions/:id/open', (req: Request, res: Response) => {
    const session = sessionStore.getById(req.params.id);
    if (!session || session.status !== 'CONNECTED') {
      res.status(409).json({ error: 'Session is not currently connected.' });
      return;
    }

    const exp = Math.floor(Date.now() / 1000) + 60;
    const sig = crypto.createHmac('sha256', config.HMAC_SECRET)
      .update(`${session.proxy_token}:${exp}`)
      .digest('hex');
    const proxyUrl = `https://${session.proxy_token}.${config.BASE_DOMAIN}`;
    res.json({ signed_url: `${proxyUrl}/?auth=${sig}&exp=${exp}` });
  });

  router.get('/sessions/:id', (req: Request, res: Response) => {
    const session = sessionStore.getById(req.params.id);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    res.json({
      session_id: session.session_id,
      code: session.code,
      status: session.status,
      customer_name: session.customer_name ?? null,
      customer_phone: session.customer_phone ?? null,
      router_ip: session.router_ip ?? null,
      proxy_token: session.proxy_token,
      proxy_url: `https://${session.proxy_token}.${config.BASE_DOMAIN}`,
      session_expires_at: session.session_expires_at?.toISOString() ?? null,
      remaining_seconds: sessionStore.getRemainingSeconds(session),
    });
  });

  router.post('/sessions/:id/extend', (req: Request, res: Response) => {
    const parsed = extendSessionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid add_minutes' });
      return;
    }

    const updated = sessionStore.extendSession(req.params.id, parsed.data.add_minutes);
    if (!updated) {
      res.status(404).json({ error: 'Active connected session not found' });
      return;
    }

    res.json({
      session_id: updated.session_id,
      session_expires_at: updated.session_expires_at?.toISOString() ?? null,
      remaining_seconds: sessionStore.getRemainingSeconds(updated),
    });
  });

  router.post('/sessions/:id/end', (req: Request, res: Response) => {
    const ended = sessionStore.endSession(req.params.id, 'ADMIN_ENDED', 'ENDED');
    if (!ended) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }

    res.json({
      session_id: ended.session_id,
      status: ended.status,
    });
  });

  return router;
}

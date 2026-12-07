import { Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { metricsRegistry } from '@homemind/observability';

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function metricsHandler(req: Request, res: Response): void {
  const configuredToken = process.env.METRICS_AUTH_TOKEN;
  const isDev = process.env.NODE_ENV !== 'production';

  // SECURITY: Never trust X-Forwarded-For for loopback checks (easily spoofed by clients).
  // Only trust the actual TCP socket peer address.
  const peerIp = req.socket.remoteAddress || '';
  const isDirectLoopback =
    peerIp === '127.0.0.1' ||
    peerIp === '::1' ||
    peerIp === '::ffff:127.0.0.1';

  if (configuredToken) {
    const authHeader = req.headers['authorization'];
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
    const headerToken = (req.headers['x-metrics-token'] as string | undefined)?.trim();
    const token = bearerToken || headerToken;

    const validToken = Boolean(token && safeTokenEquals(token, configuredToken));
    if (!validToken && !isDirectLoopback) {
      res.status(403).json({ error: 'Access forbidden: invalid metrics authorization token' });
      return;
    }
  } else if (!isDev && !isDirectLoopback && process.env.METRICS_ALLOW_UNAUTHENTICATED !== 'true') {
    res.status(403).json({ error: 'Access forbidden: metrics endpoint is restricted to internal callers' });
    return;
  }

  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(metricsRegistry.getMetricsText());
}

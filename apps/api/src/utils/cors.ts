import { config } from '../config';

const PRODUCTION_ALLOWED_ORIGINS = [
  config.frontendUrl,
  'https://home-mind-ai-iota.vercel.app',
  ...(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  // Capacitor native Android/iOS WebView origins
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
].filter(Boolean);

const DEV_LOCAL_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
];

const DEV_LAN_REGEX =
  /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/;

// Optional Vercel preview URLs strictly scoped to this project prefix
const PROJECT_PREVIEW_REGEX = /^https:\/\/home-mind-ai(-[a-z0-9-]+)?\.vercel\.app$/i;

export function isOriginAllowed(origin?: string): boolean {
  // Allow non-browser clients (native mobile, curl, server-to-server)
  if (!origin) return true;

  const normalized = origin.replace(/\/+$/, '');

  if (PRODUCTION_ALLOWED_ORIGINS.includes(normalized)) {
    return true;
  }

  if (PROJECT_PREVIEW_REGEX.test(normalized)) {
    return true;
  }

  if (!config.isProduction) {
    if (DEV_LOCAL_ORIGINS.includes(normalized) || DEV_LAN_REGEX.test(normalized)) {
      return true;
    }
  }

  return false;
}

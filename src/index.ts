import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';

export interface SiteEvent {
  path: string;
  method: string;
  timestamp: string;
  status: number;
  ua?: string;
  accept?: string;
  country?: string;
  city?: string;
  region?: string;
  referrer?: string;
  ip?: string;
  vercel_id?: string;
}

export interface SeeLLMOptions {
  apiUrl?: string;
  adapterId?: string;
  adapterSecret?: string;
  orgId?: string;
  siteDomain?: string;
  excludePathPrefixes?: string[];
  excludePaths?: string[];
  middleware?: (request: NextRequest, event: NextFetchEvent) => Response | Promise<Response>;
}

interface ResolvedConfig {
  apiUrl: string;
  adapterId: string;
  adapterSecret: string;
  orgId: string;
  siteDomain: string;
}

const DEFAULT_EXCLUDE_PREFIXES = [
  '/_next/static',
  '/_next/image',
  '/favicon.ico',
  '/robots.txt',
  '/sitemap.xml',
  '/opengraph-image',
  '/apple-touch-icon',
];

const DEFAULT_EXCLUDE_PATHS = [
  '/favicon.ico',
  '/robots.txt',
  '/sitemap.xml',
];

export function shouldSkipPath(
  pathname: string,
  excludePathPrefixes: string[] = DEFAULT_EXCLUDE_PREFIXES,
  excludePaths: string[] = DEFAULT_EXCLUDE_PATHS,
) {
  if (excludePaths.includes(pathname)) return true;
  if (excludePathPrefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return true;
  }
  return /\.[a-zA-Z0-9]{2,8}$/.test(pathname);
}

export function createSiteEvent(request: Request, status = 200): SiteEvent {
  const url = new URL(request.url);
  const maybeVercelRequest = request as Request & {
    geo?: {
      country?: string;
      city?: string;
      region?: string;
    };
    ip?: string;
  };

  const forwardedFor = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();

  return {
    path: `${url.pathname}${url.search}`,
    method: request.method,
    timestamp: new Date().toISOString(),
    status,
    ua: request.headers.get('user-agent') || undefined,
    accept: request.headers.get('accept') || undefined,
    referrer: request.headers.get('referer') || undefined,
    country: maybeVercelRequest.geo?.country || request.headers.get('x-vercel-ip-country') || undefined,
    city: maybeVercelRequest.geo?.city || request.headers.get('x-vercel-ip-city') || undefined,
    region: maybeVercelRequest.geo?.region || request.headers.get('x-vercel-ip-country-region') || undefined,
    ip: forwardedFor || maybeVercelRequest.ip || request.headers.get('x-real-ip') || undefined,
    vercel_id: request.headers.get('x-vercel-id') || undefined,
  };
}

export function withSeeLLM(options: SeeLLMOptions = {}) {
  return async function seellmMiddleware(request: NextRequest, event: NextFetchEvent) {
    const response = options.middleware
      ? await options.middleware(request, event)
      : NextResponse.next();

    const url = new URL(request.url);
    if (shouldSkipPath(url.pathname, options.excludePathPrefixes, options.excludePaths)) {
      return response;
    }

    const config = resolveConfig(options, request);
    if (!config) {
      return response;
    }

    const siteEvent = createSiteEvent(request, response.status || 200);
    const sendPromise = sendEvents([siteEvent], config).catch((error) => {
      console.error('[SeeLLM] Failed to send Vercel middleware event', error);
    });

    if (event?.waitUntil) {
      event.waitUntil(sendPromise);
    } else {
      void sendPromise;
    }

    return response;
  };
}

function resolveConfig(options: SeeLLMOptions, request: Request): ResolvedConfig | null {
  const apiUrl = options.apiUrl || process.env.SEELLM_API_URL || 'https://api.seellm.link';
  const adapterId = options.adapterId || process.env.SEELLM_ADAPTER_ID || '';
  const adapterSecret = options.adapterSecret || process.env.SEELLM_ADAPTER_SECRET || '';
  const orgId = options.orgId || process.env.SEELLM_ORG_ID || '';
  const siteDomain = options.siteDomain || process.env.SEELLM_SITE_DOMAIN || new URL(request.url).hostname;

  if (!adapterId || !adapterSecret || !orgId) {
    return null;
  }

  return {
    apiUrl,
    adapterId,
    adapterSecret,
    orgId,
    siteDomain,
  };
}

async function sendEvents(events: SiteEvent[], config: ResolvedConfig) {
  if (!events.length) return;

  const body = JSON.stringify({
    runtime: 'vercel_edge',
    events,
  });
  const timestamp = new Date().toISOString();
  const signature = await signPayload(config.adapterSecret, timestamp, body);

  const response = await fetch(`${config.apiUrl}/api/site-events/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Seellm-Org-Id': config.orgId,
      'X-Seellm-Adapter-Id': config.adapterId,
      'X-Seellm-Timestamp': timestamp,
      'X-Seellm-Signature': signature,
      'X-Site-Domain': config.siteDomain,
    },
    body,
  });

  if (!response.ok) {
    console.error(`[SeeLLM] Vercel middleware ingest failed: ${response.status} ${response.statusText}`);
  }
}

async function signPayload(secret: string, timestamp: string, payload: string): Promise<string> {
  const message = `${timestamp}.${payload}`;
  const encoder = new TextEncoder();
  const data = encoder.encode(message);
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, data);
  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

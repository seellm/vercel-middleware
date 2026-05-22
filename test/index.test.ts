import { describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { createSiteEvent, shouldSkipPath, withSeeLLM } from '../src/index';

function makeRequest(url = 'https://example.com/pricing?plan=pro', headers?: HeadersInit): NextRequest {
  const request = new Request(url, {
    headers: {
      'user-agent': 'GPTBot/1.0',
      accept: 'text/html',
      referer: 'https://chat.openai.com/',
      'x-forwarded-for': '203.0.113.10',
      'x-vercel-id': 'iad1::abc123',
      ...headers,
    },
  }) as NextRequest & {
    geo?: {
      country?: string;
      city?: string;
      region?: string;
    };
    ip?: string;
  };

  request.geo = {
    country: 'US',
    city: 'New York',
    region: 'NY',
  };
  request.ip = '203.0.113.99';
  return request;
}

describe('shouldSkipPath', () => {
  it('skips common static assets by default', () => {
    expect(shouldSkipPath('/_next/static/chunk.js')).toBe(true);
    expect(shouldSkipPath('/_next/image')).toBe(true);
    expect(shouldSkipPath('/favicon.ico')).toBe(true);
    expect(shouldSkipPath('/pricing')).toBe(false);
  });

  it('supports custom path exclusions', () => {
    expect(shouldSkipPath('/internal/health', ['/internal'], [])).toBe(true);
    expect(shouldSkipPath('/preview', [], ['/preview'])).toBe(true);
  });
});

describe('createSiteEvent', () => {
  it('extracts raw request evidence for API-side classification', () => {
    const event = createSiteEvent(makeRequest(), 202);

    expect(event).toMatchObject({
      path: '/pricing?plan=pro',
      method: 'GET',
      status: 202,
      ua: 'GPTBot/1.0',
      accept: 'text/html',
      referrer: 'https://chat.openai.com/',
      country: 'US',
      city: 'New York',
      region: 'NY',
      ip: '203.0.113.10',
      vercel_id: 'iad1::abc123',
    });
    expect(event.timestamp).toEqual(expect.any(String));
  });
});

describe('withSeeLLM', () => {
  it('returns a Next middleware response and queues send work with waitUntil', async () => {
    const waitUntil = vi.fn();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 202 }));
    const middleware = withSeeLLM({
      adapterId: 'adapter_123',
      adapterSecret: 'secret_123',
      orgId: 'org_123',
      siteDomain: 'example.com',
    });

    const response = await middleware(makeRequest(), { waitUntil } as never);

    expect(response.status).toBe(200);
    expect(waitUntil).toHaveBeenCalledOnce();

    await waitUntil.mock.calls[0]?.[0];
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.seellm.link/api/site-events/ingest',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'X-Seellm-Adapter-Id': 'adapter_123',
          'X-Seellm-Org-Id': 'org_123',
          'X-Site-Domain': 'example.com',
        }),
      }),
    );

    fetchMock.mockRestore();
  });

  it('does not send when credentials are missing', async () => {
    const waitUntil = vi.fn();
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const middleware = withSeeLLM({
      adapterId: '',
      adapterSecret: '',
      orgId: '',
      siteDomain: 'example.com',
    });

    const response = await middleware(makeRequest(), { waitUntil } as never);

    expect(response.status).toBe(200);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockRestore();
  });
});

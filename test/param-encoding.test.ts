import type { Har } from 'har-format';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import http from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import fetchHAR from '../src/index.js';

/**
 * `URL.searchParams` decodes percent-encoded query values, and a truthiness check on form params
 * drops empty strings. These tests lock the request that actually goes out on the wire.
 *
 * @see {@link https://github.com/readmeio/fetch-har/issues/596}
 */
describe('query string and form param encoding', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => {
        body += chunk;
      });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ url: req.url, body }));
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });

    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
    });
  });

  function harFor(request: Record<string, unknown>): Har {
    return {
      log: {
        entries: [
          {
            request: {
              httpVersion: 'HTTP/1.1',
              headers: [],
              cookies: [],
              headersSize: -1,
              bodySize: -1,
              queryString: [],
              method: 'GET',
              url: base,
              ...request,
            },
          },
        ],
      },
    } as unknown as Har;
  }

  async function send(request: Record<string, unknown>) {
    const res = await fetchHAR(harFor(request));
    return res.json() as Promise<{ url: string; body: string }>;
  }

  describe('query strings', () => {
    it('preserves percent-encoded params already on the URL when merging queryString', async () => {
      const filter = await send({
        method: 'GET',
        url: `${base}/search?filter=a%26b%3Dc`,
        queryString: [{ name: 'page', value: '2' }],
      });
      const hash = await send({
        method: 'GET',
        url: `${base}/search?q=hash%23data`,
        queryString: [{ name: 'page', value: '2' }],
      });

      expect(filter).toStrictEqual({ url: '/search?filter=a%26b%3Dc&page=2', body: '' });
      expect(hash).toStrictEqual({ url: '/search?q=hash%23data&page=2', body: '' });
    });

    it('preserves `+` and repeated params already on the URL', async () => {
      const res = await send({
        method: 'GET',
        url: `${base}/search?q=a+b&foo=bar&foo=baz`,
        queryString: [{ name: 'page', value: '2' }],
      });

      expect(res.url).toBe('/search?q=a+b&foo=bar&foo=baz&page=2');
    });

    it('does not re-encode queryString values that are already encoded', async () => {
      const res = await send({
        method: 'GET',
        url: `${base}/search?q=hash%23data`,
        queryString: [{ name: 'filter', value: 'a%26b%3Dc' }],
      });

      expect(res.url).toBe('/search?q=hash%23data&filter=a%26b%3Dc');
    });

    it('keeps a real fragment from being confused with an encoded hash', async () => {
      const seen: string[] = [];
      const current = globalThis.fetch;
      globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (typeof input === 'string') seen.push(input);
        else if (input instanceof URL) seen.push(input.href);
        else seen.push(input.url);

        return current(input, init);
      }) as typeof fetch;

      try {
        const res = await send({
          method: 'GET',
          url: `${base}/search?q=hash%23data#section`,
          queryString: [{ name: 'page', value: '2' }],
        });

        expect(res.url).toBe('/search?q=hash%23data&page=2');
        expect(seen[0]).toBe(`${base}/search?q=hash%23data&page=2#section`);
      } finally {
        globalThis.fetch = current;
      }
    });
  });

  describe('form params', () => {
    it('keeps empty and repeated application/x-www-form-urlencoded params', async () => {
      const res = await send({
        method: 'POST',
        url: `${base}/form`,
        postData: {
          mimeType: 'application/x-www-form-urlencoded',
          params: [
            { name: 'a', value: '1' },
            { name: 'b', value: '' },
            { name: 't', value: 'x' },
            { name: 't', value: 'y' },
            { name: 'q', value: 'a&b=c' },
          ],
        },
      });

      expect(res).toStrictEqual({
        url: '/form',
        body: 'a=1&b=&t=x&t=y&q=a%26b%3Dc',
      });
    });

    it('keeps empty and repeated multipart/form-data params', async () => {
      const res = await send({
        method: 'POST',
        url: `${base}/form`,
        postData: {
          mimeType: 'multipart/form-data',
          params: [
            { name: 'a', value: '1' },
            { name: 'b', value: '' },
            { name: 't', value: 'x' },
            { name: 't', value: 'y' },
          ],
        },
      });

      expect(res.url).toBe('/form');
      expect(res.body).toMatch(/name="a"\r\n\r\n1\r\n/);
      expect(res.body).toMatch(/name="b"\r\n\r\n\r\n/);
      expect(res.body).toMatch(/name="t"\r\n\r\nx\r\n/);
      expect(res.body).toMatch(/name="t"\r\n\r\ny\r\n/);
    });
  });
});

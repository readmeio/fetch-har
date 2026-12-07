import type { Express } from 'express';
import type { Har } from 'har-format';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import fetchHAR from '../src/index.js';

/**
 * `URL.searchParams` decodes percent-encoded query values, and a truthiness check on form params
 * drops empty strings. These tests lock the request that actually goes out on the wire.
 *
 * @see {@link https://github.com/readmeio/fetch-har/issues/596}
 */
describe('query string and form param encoding', () => {
  let app: Express;
  let listener: Server;
  let base: string;

  beforeAll(async () => {
    app = express();

    // Read the body as text for every content type so the assertions can check the bytes that
    // were actually sent, including an empty urlencoded value and the multipart payload.
    app.use(express.text({ type: () => true }));
    app.use((req, res) => {
      res.json({ url: req.originalUrl, body: req.body ?? '' });
    });

    listener = await app.listen();
    base = `http://localhost:${(listener.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    return listener.close();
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

    it('does not send a named param again when the URL already has it', async () => {
      const captured = await send({
        method: 'GET',
        url: `${base}/p?a=1&b=x%20y`,
        queryString: [
          { name: 'a', value: '1' },
          { name: 'b', value: 'x%20y' },
        ],
      });
      const differentValue = await send({
        method: 'GET',
        url: `${base}/p?page=1`,
        queryString: [{ name: 'page', value: '2' }],
      });
      const listedMoreOften = await send({
        method: 'GET',
        url: `${base}/p?a=1`,
        queryString: [
          { name: 'a', value: '1' },
          { name: 'a', value: '1' },
        ],
      });

      expect(captured.url).toBe('/p?a=1&b=x%20y');
      expect(differentValue.url).toBe('/p?page=1&page=2');
      expect(listedMoreOften.url).toBe('/p?a=1&a=1');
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

    it('compares named params with the URL without decoding them', async () => {
      const hexCase = await send({
        method: 'GET',
        url: `${base}/p?q=%7b%7d`,
        queryString: [{ name: 'q', value: '%7B%7D' }],
      });
      const parserEncoded = await send({
        method: 'GET',
        url: `${base}/p?q={"a": 1}`,
        queryString: [{ name: 'q', value: '{"a": 1}' }],
      });
      const reserved = await send({
        method: 'GET',
        url: `${base}/p?q=a%2Bb`,
        queryString: [{ name: 'q', value: 'a+b' }],
      });

      expect(hexCase.url).toBe('/p?q=%7b%7d');
      expect(parserEncoded.url).toBe('/p?q={%22a%22:%201}');
      expect(reserved.url).toBe('/p?q=a%2Bb&q=a+b');
    });

    it('matches an entry with an empty value against a bare `name` segment on the URL', async () => {
      const bare = await send({
        method: 'GET',
        url: `${base}/p?debug`,
        queryString: [{ name: 'debug', value: '' }],
      });
      const withEquals = await send({
        method: 'GET',
        url: `${base}/p?debug=`,
        queryString: [{ name: 'debug', value: '' }],
      });
      const notOnUrl = await send({
        method: 'GET',
        url: `${base}/p`,
        queryString: [{ name: 'debug', value: '' }],
      });

      expect(bare.url).toBe('/p?debug');
      expect(withEquals.url).toBe('/p?debug=');
      expect(notOnUrl.url).toBe('/p?debug=');
    });

    it('drops an entry with no name and no value', async () => {
      const onlyEmpty = await send({
        method: 'GET',
        url: `${base}/p`,
        queryString: [{ name: '', value: '' }],
      });
      const withNamed = await send({
        method: 'GET',
        url: `${base}/p`,
        queryString: [{ name: '', value: '' }, { name: 'page', value: '2' }, {}],
      });

      expect(onlyEmpty.url).toBe('/p');
      expect(withNamed.url).toBe('/p?page=2');
    });

    it('treats a missing `value` as empty', async () => {
      const res = await send({
        method: 'GET',
        url: `${base}/p`,
        queryString: [{ name: 'a' }],
      });

      expect(res.url).toBe('/p?a=');
    });

    it('sends an entry with an empty name as `=value`', async () => {
      const notOnUrl = await send({
        method: 'GET',
        url: `${base}/p`,
        queryString: [{ name: '', value: 'foo' }],
      });
      const onUrl = await send({
        method: 'GET',
        url: `${base}/p?=foo`,
        queryString: [{ name: '', value: 'foo' }],
      });

      expect(notOnUrl.url).toBe('/p?=foo');
      expect(onUrl.url).toBe('/p?=foo');
    });

    it('sends the query when the fragment holds characters the URL parser encodes', async () => {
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
          url: `${base}/p?page=1#a b`,
          queryString: [{ name: 'x', value: '1' }],
        });

        expect(res.url).toBe('/p?page=1&x=1');
        expect(seen[0]).toBe(`${base}/p?page=1&x=1#a%20b`);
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

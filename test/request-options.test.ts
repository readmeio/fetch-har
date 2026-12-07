import type { Har } from 'har-format';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import fetchHAR from '../src/index.js';

/**
 * These cases check the `RequestInit` that `fetchHAR` hands to `fetch`, so they stub `fetch`
 * instead of sending anything over the network.
 */
describe('#fetchHAR (request options)', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, 'fetch'>>;

  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(''));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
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
              method: 'POST',
              url: 'https://example.com/post',
              ...request,
            },
          },
        ],
      },
    } as unknown as Har;
  }

  async function send(request: Record<string, unknown>, opts?: Parameters<typeof fetchHAR>[1]) {
    await fetchHAR(harFor(request), opts);

    const [, init] = fetchSpy.mock.calls[0];
    return init as RequestInit & { headers: Headers };
  }

  function multipart(params: Record<string, unknown>[]) {
    return { postData: { mimeType: 'multipart/form-data', params } };
  }

  async function formFile(init: RequestInit, name = 'file') {
    const file = (init.body as FormData).get(name) as File;
    return { name: file.name, type: file.type, text: await file.text() };
  }

  describe('cookies', () => {
    it('sends cookies as a header when `window` exists without `document`', async () => {
      vi.stubGlobal('window', {});

      const init = await send({ cookies: [{ name: 'session', value: 'a b' }] });

      expect(init.headers.get('cookie')).toBe('session=a%20b');
      expect(init.credentials).toBeUndefined();
    });
  });

  describe('application/x-www-form-urlencoded', () => {
    it('leaves out a param that has no value', async () => {
      const init = await send({
        postData: {
          mimeType: 'application/x-www-form-urlencoded',
          params: [{ name: 'a', value: '1' }, { name: 'missing' }],
        },
      });

      expect(init.body).toBe('a=1');
    });
  });

  describe('multipart', () => {
    it('sends `multipart/alternative` as form data without the HAR `Content-Type`', async () => {
      const init = await send({
        headers: [{ name: 'Content-Type', value: 'multipart/alternative' }],
        postData: { mimeType: 'multipart/alternative', params: [{ name: 'a', value: '1' }] },
      });

      expect(init.body).toBeInstanceOf(FormData);
      expect((init.body as FormData).get('a')).toBe('1');
      expect(init.headers.has('content-type')).toBe(false);
    });

    it('leaves out a param that has no value', async () => {
      const init = await send(multipart([{ name: 'a', value: '1' }, { name: 'missing' }]));

      expect([...(init.body as FormData).keys()]).toStrictEqual(['a']);
    });

    it('falls back to the HAR data URL when `files` has no entry for the file', async () => {
      const init = await send(
        multipart([
          {
            name: 'file',
            fileName: 'owl%20bert.png',
            contentType: 'text/plain',
            value: 'data:text/plain;name=owl%20bert.png;base64,aGVsbG8=',
          },
        ]),
        { files: { 'other.png': Buffer.from('not this one') } },
      );

      await expect(formFile(init)).resolves.toStrictEqual({
        name: 'owl%20bert.png',
        type: 'text/plain',
        text: 'data:text/plain;name=owl%20bert.png;base64,aGVsbG8=',
      });
    });

    it('sends a Buffer from `files` with no type when the param has no `contentType`', async () => {
      const init = await send(multipart([{ name: 'file', fileName: 'notes.txt' }]), {
        files: { 'notes.txt': Buffer.from('hello') },
      });

      await expect(formFile(init)).resolves.toStrictEqual({ name: 'notes.txt', type: '', text: 'hello' });
    });

    it("uses the param's `contentType` when the data URL has none", async () => {
      const withParamType = await send(
        multipart([{ name: 'file', fileName: 'a.txt', contentType: 'text/csv', value: 'data:,a' }]),
      );

      fetchSpy.mockClear();
      const withoutAnyType = await send(multipart([{ name: 'file', fileName: 'a.txt', value: 'data:,a' }]));

      expect((await formFile(withParamType)).type).toBe('text/csv');
      expect((await formFile(withoutAnyType)).type).toBe('');
    });

    it('sends a value that is not a data URL with no type when the param has no `contentType`', async () => {
      const init = await send(multipart([{ name: 'file', fileName: 'a.txt', value: 'plain contents' }]));

      await expect(formFile(init)).resolves.toStrictEqual({ name: 'a.txt', type: '', text: 'plain contents' });
    });
  });

  describe('params with any other mime type', () => {
    it('sends the params as a JSON object', async () => {
      const init = await send({
        postData: {
          mimeType: 'application/json',
          params: [
            { name: 'id', value: '8' },
            { name: 'active', value: 'true' },
            { name: 'category', value: '{"id":6}' },
            { name: 'name', value: 'buster' },
            { name: 'empty', value: '' },
            { name: 'missing' },
          ],
        },
      });

      expect(init.body).toBe('{"id":8,"active":true,"category":{"id":6},"name":"buster","empty":""}');
    });

    it('sends the params as a JSON object when the HAR has no `mimeType`', async () => {
      const init = await send({ postData: { params: [{ name: 'a', value: '1' }] } });

      expect(init.body).toBe('{"a":1}');
    });
  });

  describe('raw payloads', () => {
    it('sends `postData.text` as-is when `files` is supplied but the text is not a data URL', async () => {
      const init = await send(
        { postData: { mimeType: 'text/plain', text: 'just text' } },
        { files: { 'owlbert.png': Buffer.from('unused') } },
      );

      expect(init.body).toBe('just text');
    });

    it('keeps a `Content-Length` header from the HAR when streaming a File from `files`', async () => {
      const init = await send(
        {
          headers: [{ name: 'Content-Length', value: '5' }],
          postData: { mimeType: 'text/plain', text: 'data:text/plain;name=a.txt;base64,aGk=' },
        },
        { files: { 'a.txt': new File(['hello world'], 'a.txt', { type: 'text/plain' }) } },
      );

      expect(init.body).toBeInstanceOf(ReadableStream);
      expect(init.duplex).toBe('half');
      expect(init.headers.get('content-length')).toBe('5');
    });
  });
});

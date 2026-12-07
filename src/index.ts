import type { FetchHAROptions, RequestInitWithDuplex } from './types.js';
import type { DataURL as npmDataURL } from '@readme/data-urls';
import type { Har, QueryString } from 'har-format';

import { parse as parseDataUrl } from '@readme/data-urls';

type DataURL = npmDataURL & {
  // `parse-data-url` doesn't explicitly support `name` in data URLs but if it's there it'll be
  // returned back to us.
  name?: string;
};

function isBrowser() {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isBuffer(value: unknown): value is Buffer {
  return typeof Buffer !== 'undefined' && Buffer.isBuffer(value);
}

function isFile(value: unknown): value is File {
  if (value instanceof File) {
    /**
     * The `Blob` polyfill on Node comes back as being an instanceof `File`. Because passing a Blob
     * into a File will end up with a corrupted file we want to prevent this.
     *
     * This object identity crisis does not happen in the browser.
     */
    return value.constructor.name === 'File';
  }

  return false;
}

function getFileFromSuppliedFiles(filename: string, files: FetchHAROptions['files']) {
  if (files && filename in files) {
    return files[filename];
  } else if (files && decodeURIComponent(filename) in files) {
    return files[decodeURIComponent(filename)];
  }

  return false;
}

/**
 * Put an encoded query segment into a canonical form for comparison. Characters that the URL
 * parser percent-encodes (a space, `"`, `<`, `>`, `'`) are encoded the same way they are on
 * `URL.search`, and percent-encoded hex digits are uppercased so `%7b` and `%7B` compare equal.
 * Nothing is decoded: `%2B` and `+`, or `%26` and `&`, mean different things on the wire.
 */
function normalizeEncodedSegment(segment: string) {
  // A `#` would end the query, so encode it before handing the segment to the parser.
  const parsed = new URL(`http://localhost/?${segment.replace(/#/g, '%23')}`).search.slice(1);
  return parsed.replace(/%[0-9a-f]{2}/gi, triplet => triplet.toUpperCase());
}

/**
 * Normalize a segment for comparison against a raw segment. A leading `=` is dropped, because a
 * browser records `?=foo` as a nameless entry with the value `foo`.
 */
function normalizeRawSegment(segment: string) {
  return normalizeEncodedSegment(segment).replace(/^=/, '');
}

/**
 * Split a query on `&`, dropping the empty pieces that a leading, trailing, or doubled `&` leaves.
 */
function splitSegments(query: string) {
  return query.split('&').filter(Boolean);
}

/**
 * True when the query `segments` already hold every segment of `needle`, side by side and in order.
 */
function querystringIncludes(segments: readonly string[], needle: readonly string[]) {
  for (let start = 0; start + needle.length <= segments.length; start += 1) {
    if (needle.every((part, i) => segments[start + i] === part)) {
      return true;
    }
  }

  return false;
}

/**
 * Append HAR `queryString` entries onto a URL search that is already encoded.
 *
 * A HAR lists the query in both `request.url` and `queryString`, so an entry that the URL
 * already has is not sent again.
 *
 * A named param is skipped when the URL has the same `name=value` segment. Each URL segment
 * covers one entry, so a key that is listed more often than it appears on the URL is still
 * repeated.
 *
 * An empty name is a raw segment (an OpenAPI `querystring` parameter, as `@readme/oas-to-har`
 * writes it). It is sent without a leading `=`, and it is skipped when the query already holds
 * it, either from the URL or from an earlier entry. A URL segment `=foo` holds the raw segment
 * `foo`, because that is how a browser records `?=foo`. A raw value may hold several
 * `&`-separated segments; it counts as present only when those segments appear together and in
 * order.
 */
function appendQueryString(search: string, queryString: readonly QueryString[]): string {
  let query = search;
  const unmatchedUrlSegments = splitSegments(search).map(normalizeEncodedSegment);

  for (const param of queryString) {
    if (param.name !== '') {
      const segment = `${param.name}=${param.value}`;
      const onUrl = unmatchedUrlSegments.indexOf(normalizeEncodedSegment(segment));
      if (onUrl !== -1) {
        unmatchedUrlSegments.splice(onUrl, 1);
      } else {
        query = query ? `${query}&${segment}` : segment;
      }
    } else if (param.value) {
      const parts = splitSegments(param.value);

      // Split the string being built, so the check uses the same `&` boundaries that will be sent.
      const segments = splitSegments(query).map(normalizeRawSegment);
      if (parts.length && !querystringIncludes(segments, parts.map(normalizeRawSegment))) {
        const value = parts.join('&');
        query = query ? `${query}&${value}` : value;
      }
    }
  }

  return query;
}

export default async function fetchHAR(har: Har, opts: FetchHAROptions = {}): Promise<Response> {
  if (!har) throw new Error('Missing HAR definition');
  if (!har.log?.entries?.length) throw new Error('Missing log.entries array');

  if (!globalThis.Blob) {
    try {
      const NodeBlob = (await import('buffer')).Blob;
      // @ts-expect-error the types don't match exactly, which is expected!
      globalThis.Blob = NodeBlob;
    } catch {
      throw new Error(
        'The Blob API is required for this library. https://developer.mozilla.org/en-US/docs/Web/API/Blob',
      );
    }
  }

  if (!globalThis.File) {
    try {
      const NodeFile = (await import('buffer')).File;
      // @ts-expect-error the types don't match exactly, which is expected!
      globalThis.File = NodeFile;
    } catch {
      throw new Error(
        'The File API is required for this library. https://developer.mozilla.org/en-US/docs/Web/API/File',
      );
    }
  }

  const { request } = har.log.entries[0];
  const { url } = request;
  let querystring = '';
  let shouldSetDuplex = false;

  const options: RequestInitWithDuplex = {
    // If we have custom options for the `Request` API we need to add them in here now before we
    // fill it in with everything we need from the HAR.
    ...(opts.init ? opts.init : {}),
    method: request.method,
  };

  if (!options.headers) {
    options.headers = new Headers();
  } else if (typeof options.headers === 'object' && !(options.headers instanceof Headers) && options.headers !== null) {
    options.headers = new Headers(options.headers);
  }

  const headers: Headers = options.headers;
  if ('headers' in request && request.headers.length) {
    request.headers.forEach(header => {
      try {
        headers.append(header.name, header.value);
      } catch {
        /**
         * `Headers.append()` will throw errors if the header name is not a legal HTTP header name,
         * like `X-API-KEY (Header)`. If that happens instead of tossing the error back out, we
         * should silently just ignore
         * it.
         */
      }
    });
  }

  if ('cookies' in request && request.cookies.length) {
    /**
     * As the browser fetch API can't set custom cookies for requests, they instead need to be
     * defined on the document and passed into the request via `credentials: include`. Since this
     * is a browser-specific quirk, that should only
     * happen in browsers!
     */
    if (isBrowser()) {
      request.cookies.forEach(cookie => {
        document.cookie = `${encodeURIComponent(cookie.name)}=${encodeURIComponent(cookie.value)}`;
      });

      options.credentials = 'include';
    } else {
      headers.append(
        'cookie',
        request.cookies
          .map(cookie => `${encodeURIComponent(cookie.name)}=${encodeURIComponent(cookie.value)}`)
          .join('; '),
      );
    }
  }

  if ('postData' in request) {
    if (request.postData && 'params' in request.postData) {
      if (!('mimeType' in request.postData)) {
        // @ts-expect-error HAR spec requires that `mimeType` is always present but it might not be.
        request.postData.mimeType = 'application/octet-stream';
      }

      switch (request.postData.mimeType) {
        case 'application/x-www-form-urlencoded': {
          /**
           * Since the content we're handling here is to be encoded as
           * `application/x-www-form-urlencoded`, this should override any other `Content-Type`
           * headers that are present in the HAR. This is how Postman handles this case when
           * building code snippets!
           *
           * @see {@link https://github.com/github/fetch/issues/263#issuecomment-209530977}
           */
          headers.set('Content-Type', request.postData.mimeType);

          const encodedParams = new URLSearchParams();
          request.postData.params?.forEach(param => {
            // Keep empty strings (`b=`) and repeated names. A truthiness check drops `""`, and
            // `URLSearchParams#set` overwrites earlier values that share a name.
            if (param.value != null) encodedParams.append(param.name, param.value);
          });

          options.body = encodedParams.toString();
          break;
        }

        case 'multipart/alternative':
        case 'multipart/form-data':
        case 'multipart/mixed':
        case 'multipart/related': {
          /**
           * If there's a `Content-Type` header set we need to remove it. We're doing this because
           * when we pass the form data object into `fetch` that'll set a proper `Content-Type`
           * header for this request that also includes the boundary used on the content.
           *
           * If we don't do this, then consumers won't be able to parse out the payload because
           * they won't know what the boundary to split on it.
           */
          if (headers.has('Content-Type')) {
            headers.delete('Content-Type');
          }

          const form = new FormData();

          request.postData.params?.forEach(param => {
            if ('fileName' in param && param.fileName) {
              if (opts.files) {
                const fileContents = getFileFromSuppliedFiles(param.fileName, opts.files);
                if (fileContents) {
                  // If the file we've got available to us is a Buffer then we need to convert it so
                  // that the FormData API can use it.
                  if (isBuffer(fileContents)) {
                    form.append(
                      param.name,
                      new File([new Uint8Array(fileContents)], param.fileName, {
                        type: param.contentType || undefined,
                      }),
                      param.fileName,
                    );

                    return;
                  } else if (isFile(fileContents)) {
                    form.append(param.name, fileContents as Blob, param.fileName);
                    return;
                  }

                  throw new TypeError(
                    'An unknown object has been supplied into the `files` config for use. We only support instances of the File API and Node Buffer objects.',
                  );
                }
              }

              if ('value' in param && param.value) {
                let paramBlob: Blob;
                const parsed = parseDataUrl(param.value);
                if (parsed) {
                  // If we were able to parse out this data URL we don't need to transform its data
                  // into a buffer for `Blob` because that supports data URLs already.
                  paramBlob = new Blob([param.value], { type: parsed.contentType || param.contentType || undefined });
                } else {
                  paramBlob = new Blob([param.value], { type: param.contentType || undefined });
                }

                form.append(param.name, paramBlob, param.fileName);
                return;
              }

              throw new Error(
                "The supplied HAR has a postData parameter with `fileName`, but neither `value` content within the HAR or any file buffers were supplied with the `files` option. Since this library doesn't have access to the filesystem, it can't fetch that file.",
              );
            }

            // Keep empty strings. A truthiness check would drop `""`.
            if (param.value != null) form.append(param.name, param.value);
          });

          options.body = form;
          break;
        }

        default: {
          const formBody: Record<string, unknown> = {};
          request.postData.params?.map(param => {
            try {
              formBody[param.name] = JSON.parse(param.value || '');
            } catch {
              formBody[param.name] = param.value;
            }

            return true;
          });
        }
      }
    } else if (request.postData?.text?.length) {
      // If we've got `files` map content present, and this post data content contains a valid data
      // URL then we can substitute the payload with that file instead of the using data URL.
      if (opts.files) {
        const parsed = parseDataUrl(request.postData.text) as DataURL;
        if (parsed) {
          if (parsed?.name) {
            const fileContents = getFileFromSuppliedFiles(parsed.name, opts.files);
            if (fileContents) {
              if (isBuffer(fileContents)) {
                options.body = new Uint8Array(fileContents);
              } else if (isFile(fileContents)) {
                // `Readable.from` isn't available in browsers but the browser `Request` object can
                // handle `File` objects just fine without us having to mold it into shape.
                if (isBrowser()) {
                  options.body = fileContents;
                } else {
                  options.body = (fileContents as File).stream();
                  shouldSetDuplex = true;

                  // Supplying a polyfilled `File` stream into `Request.body` doesn't automatically
                  // add `Content-Length`.
                  if (!headers.has('content-length')) {
                    headers.set('content-length', String((fileContents as File).size));
                  }
                }
              }
            }
          }
        }
      }

      if (typeof options.body === 'undefined') {
        options.body = request.postData.text;
      }
    }

    /**
     * The fetch spec, which Node 18+ strictly abides by, now requires that `duplex` be sent with
     * requests that have payloads.
     *
     * As `RequestInit#duplex` isn't supported by any browsers, or even mentioned on MDN, we aren't
     * sending it in browser environments. This work is purely to support Node 18+ and `undici`
     * environments.
     *
     * @see {@link https://github.com/nodejs/node/issues/46221}
     * @see {@link https://github.com/whatwg/fetch/pull/1457}
     * @see {@link https://developer.mozilla.org/en-US/docs/Web/API/Request/Request}
     */
    if (shouldSetDuplex && !isBrowser()) {
      options.duplex = 'half';
    }
  }

  // We automatically assume that the HAR that we have already has query parameters encoded within
  // it so we do **not** use the `URLSearchParams` API here for composing the query string.
  //
  // Parameters already on `request.url` are copied from `URL.search`. `URL.searchParams`
  // percent-decodes `%26`, `%3D`, and `%23`, and joining those decoded values back onto the URL
  // splits the query or truncates it at `#`.
  let requestURL = url;
  if ('queryString' in request && request.queryString.length) {
    const urlObj = new URL(requestURL);

    querystring = appendQueryString(urlObj.search.slice(1), request.queryString);

    // Because anchor hashes before query strings will prevent query strings from being delivered
    // we need to pop them off and re-add them after.
    //
    // `URL.hash` is normalized (`#a b` becomes `#a%20b`), so it can't be searched for in the original
    // string. Cut the fragment off at the first `#` instead.
    const urlWithoutHash = requestURL.split('#')[0];
    requestURL = `${urlWithoutHash.split('?')[0]}${querystring ? `?${querystring}` : ''}${urlObj.hash}`;
  }

  if (opts.userAgent) {
    headers.append('User-Agent', opts.userAgent);
  }

  options.headers = headers;

  return fetch(requestURL, options);
}

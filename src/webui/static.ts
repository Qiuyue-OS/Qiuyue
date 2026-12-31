import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

function selectEncoding(accept: string | undefined, compressible: boolean) {
  if (!accept) return 'identity';
  const weights = new Map<string, number>();
  for (const item of accept.toLowerCase().split(',')) {
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(item);
    if (match) weights.set(match[1]!, Number(match[2] ?? 1));
  }
  const wildcard = weights.get('*');
  const identity = weights.get('identity');
  if (compressible) {
    const br = weights.get('br') ?? wildcard ?? 0;
    const gzip = weights.get('gzip') ?? wildcard ?? 0;
    const best = Math.max(br, gzip);
    if (best > 0 && best >= (identity ?? 0)) return br >= gzip ? 'br' : 'gzip';
  }
  // Identity is always available unless explicitly excluded, including by *;q=0.
  if ((identity ?? wildcard) !== 0) return 'identity';
}

// A strong validator identifies the actual bytes sent, including the content coding.
function representation(body: Buffer) {
  return { body, etag: '"' + createHash('sha256').update(body).digest('base64url') + '"' };
}

/** Only for static files, after access and path checks. Never retain profile data. */
export class StaticAssets {
  private readonly compressed = new Map<string, Promise<ReturnType<typeof representation>>>();

  private async compress(key: string, body: Buffer, coding: 'br' | 'gzip') {
    const cached = this.compressed.get(key);
    if (cached) {
      this.compressed.delete(key);
      this.compressed.set(key, cached);
      return cached;
    }
    const pending = (coding === 'br'
      ? brotliAsync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
      : gzipAsync(body, { level: 4 })).then(representation);
    // Share in-flight work. Retain at most 256 entries of at most 128 KiB each.
    if (this.compressed.size >= 256) this.compressed.delete(this.compressed.keys().next().value!);
    this.compressed.set(key, pending);
    let keep = false;
    try {
      const result = await pending;
      keep = result.body.length <= 128 * 1024;
      return result;
    } finally {
      if (!keep && this.compressed.get(key) === pending) this.compressed.delete(key);
    }
  }

  async get(source: Buffer, type: string, request: IncomingHttpHeaders) {
    const text = type.startsWith('text/') || type === 'image/svg+xml';
    const coding = selectEncoding(request['accept-encoding'], text && source.length >= 1024);
    const headers: Record<string, string> = { Vary: 'Accept-Encoding' };
    if (!coding) return { status: 406, body: '', headers };
    const plain = representation(source);
    const { body, etag } = coding === 'identity' ? plain : await this.compress(coding + plain.etag, source, coding);
    headers['Cache-Control'] = 'no-cache';
    headers.ETag = etag;
    if (coding !== 'identity') headers['Content-Encoding'] = coding;
    // If-None-Match on GET uses weak comparison, even for a strong response tag.
    const matches = request['if-none-match']?.split(',').some(item => {
      const tag = item.trim();
      return tag === '*' || tag === etag || tag === 'W/' + etag;
    });
    return { status: matches ? 304 : 200, body: matches ? '' : body, headers };
  }
}

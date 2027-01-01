import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BinaryMedia } from '../app-media.js';

/** Percent-decoding that answers a malformed sequence with nothing, which its caller refuses, rather than with an exception that becomes a 500. */
export const decoded = (value: string) => { try { return decodeURIComponent(value); } catch { return undefined; } };
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

/** Marks a refusal of a connection that is not loopback. Nothing ran, and the page says so (`LOCAL_ACCESS` in public/lib.js). */
export const localAccess = { code: 'local_access_required' };
export const htmlType = 'text/html; charset=utf-8';
export const REOPEN_MESSAGE = 'Profile paths changed. Close and reopen WebUI before continuing. / 数据路径已变化，请关闭并重新启动管理页进程。';

export function send(response: ServerResponse, status: number, body: string | Buffer, type = 'application/json; charset=utf-8', headers: Record<string, string> = {}) {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', ...headers });
  response.end(body);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sendBinaryMedia(request: IncomingMessage, response: ServerResponse, media: BinaryMedia) {
  const total = media.data.byteLength;
  const baseHeaders: Record<string, string> = {
    'Content-Security-Policy': "default-src 'none'",
    'Accept-Ranges': 'bytes',
    ...(media.filename && { 'Content-Disposition': `attachment; filename="${media.filename}"` }),
  };
  const rangeHeader = request.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (!match[1] && !match[2])) {
      return send(response, 416, '', 'text/plain; charset=utf-8', {
        ...baseHeaders,
        'Content-Range': `bytes */${total}`,
      });
    }
    let start: number;
    let end: number;
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) {
        return send(response, 416, '', 'text/plain; charset=utf-8', {
          ...baseHeaders,
          'Content-Range': `bytes */${total}`,
        });
      }
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || start > end) {
      return send(response, 416, '', 'text/plain; charset=utf-8', {
        ...baseHeaders,
        'Content-Range': `bytes */${total}`,
      });
    }
    const slice = media.data.subarray(start, end + 1);
    return send(response, 206, slice, media.mimeType, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(slice.byteLength),
    });
  }
  return send(response, 200, media.data, media.mimeType, {
    ...baseHeaders,
    'Content-Length': String(total),
  });
}

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ActionNotDispatchedError, NativeApiError } from '../../src/app-sdk.js';
import { validateHttpUrl, type QqBotTokenManager } from './auth.js';
import { QQ_BOT_OPERATION_MAP, type QqBotOperationSpec } from './catalog.js';

const execFileAsync = promisify(execFile);

const USER_AGENT = 'QiuyueOS-QQBot/1.0.0';
const MAX_RESPONSE_BYTES = 32_000_000;
const DEFINITE_FAILURE_STATUSES = new Set([400, 401, 403, 404, 422]);
const ALLOWED_QQ_CDN_HOSTS = /(^|\.)(qpic\.cn|qq\.com|myqcloud\.com|gtimg\.cn)$/;

const SILK_MAGIC_RAW = Buffer.from('#!SILK_V3', 'ascii');
const SILK_MAGIC_QQ = Buffer.from('\x02#!SILK_V3', 'ascii');

export function isSilkAudio(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SILK_MAGIC_RAW.byteLength) return false;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
  return buf.subarray(0, SILK_MAGIC_RAW.byteLength).equals(SILK_MAGIC_RAW)
    || (buf.byteLength >= SILK_MAGIC_QQ.byteLength && buf.subarray(0, SILK_MAGIC_QQ.byteLength).equals(SILK_MAGIC_QQ));
}

export function safeQqBotAttachmentUrl(raw: unknown, apiBaseUrl?: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let candidate = raw.trim();
  // Tencent Guild/Group attachments sometimes omit the protocol ("multimedia.nt.qq.com.cn/...")
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate) && /^[a-zA-Z0-9.-]+\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (ALLOWED_QQ_CDN_HOSTS.test(host) && !parsed.port) {
    return parsed.href;
  }
  if (apiBaseUrl) {
    try {
      const base = new URL(apiBaseUrl);
      if (base.hostname.toLowerCase() === host && base.port === parsed.port && base.protocol === parsed.protocol) {
        return parsed.href;
      }
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

export interface EncodedQqBotMedia {
  readonly __qqBotMedia?: true;
  readonly dataBase64: string;
  readonly mimeType?: string;
  readonly filename?: string;
}

export interface LoadedUploadMedia {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly filename: string;
}

export function inferQqFileType(mimeType: string, filename: string): 1 | 2 | 3 | 4 {
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  const lower = filename.toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/.test(lower)) return 1;
  if (mime.startsWith('video/') || /\.(mp4|mov|webm)$/.test(lower)) return 2;
  if (mime.includes('silk') || lower.endsWith('.silk') || lower.endsWith('.amr')) return 3;
  return 4;
}

export function defaultFilenameForMime(mimeType: string): string {
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  if (mime === 'image/png') return 'image.png';
  if (mime === 'image/jpeg') return 'image.jpg';
  if (mime === 'image/webp') return 'image.webp';
  if (mime === 'image/gif') return 'image.gif';
  if (mime === 'video/mp4') return 'video.mp4';
  if (mime === 'audio/mpeg') return 'voice.mp3';
  if (mime === 'audio/ogg') return 'voice.ogg';
  if (mime === 'audio/wav') return 'voice.wav';
  if (mime.includes('silk')) return 'voice.silk';
  return 'file.bin';
}

export interface QqBotRestClientOptions {
  readonly apiBaseUrl: string;
  readonly tokenManager: QqBotTokenManager;
  readonly fetcher?: typeof fetch;
  readonly maxFileBytes?: number;
  readonly silkEncoder?: readonly string[];
  readonly nonSilkVoiceFallback?: 'file' | 'error';
}

export class QqBotRestClient {
  readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly maxFileBytes: number;
  private readonly silkEncoder: readonly string[];
  private readonly nonSilkVoiceFallback: 'file' | 'error';

  constructor(private readonly options: QqBotRestClientOptions) {
    this.base = validateHttpUrl(options.apiBaseUrl, 'qq-bot.apiBaseUrl');
    this.fetcher = options.fetcher ?? fetch;
    this.maxFileBytes = Math.max(1, options.maxFileBytes ?? 20_000_000);
    this.silkEncoder = Array.isArray(options.silkEncoder) ? options.silkEncoder.filter(Boolean) : [];
    this.nonSilkVoiceFallback = options.nonSilkVoiceFallback === 'error' ? 'error' : 'file';
  }

  async loadMediaInput(input: unknown, signal?: AbortSignal): Promise<LoadedUploadMedia> {
    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) throw new ActionNotDispatchedError('QQ Bot media input cannot be empty.');
      if (trimmed.startsWith('base64://')) {
        const bytes = Buffer.from(trimmed.slice('base64://'.length), 'base64');
        if (!bytes.length || bytes.length > this.maxFileBytes) {
          throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
        }
        return { bytes, mimeType: 'application/octet-stream', filename: 'upload.bin' };
      }
      const dataUri = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.+)$/i.exec(trimmed);
      if (dataUri) {
        const mimeType = dataUri[1]?.trim() || 'application/octet-stream';
        const bytes = Buffer.from(dataUri[2]!, 'base64');
        if (!bytes.length || bytes.length > this.maxFileBytes) {
          throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
        }
        return { bytes, mimeType, filename: defaultFilenameForMime(mimeType) };
      }
      if (trimmed.startsWith('file://') || trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
        const filePath = trimmed.startsWith('file://') ? fileURLToPath(trimmed) : trimmed;
        return this.readLocalFile(filePath, undefined, undefined, signal);
      }
      // Raw base64 string (e.g. direct uploadGroupMedia file_data)
      const bytes = Buffer.from(trimmed, 'base64');
      if (!bytes.length || bytes.length > this.maxFileBytes) {
        throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
      }
      return { bytes, mimeType: 'application/octet-stream', filename: 'upload.bin' };
    }

    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      const mimeType = typeof record.mimeType === 'string' && record.mimeType.trim()
        ? record.mimeType.trim()
        : typeof record.contentType === 'string' && record.contentType.trim()
          ? record.contentType.trim()
          : 'application/octet-stream';
      const fallbackName = defaultFilenameForMime(mimeType);
      const filename = typeof record.filename === 'string' && record.filename.trim()
        ? basename(record.filename.trim())
        : fallbackName;

      if (record.data instanceof Uint8Array) {
        const bytes = Buffer.from(record.data.buffer, record.data.byteOffset, record.data.byteLength);
        if (!bytes.length || bytes.length > this.maxFileBytes) {
          throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
        }
        return { bytes, mimeType, filename };
      }
      if (typeof record.dataBase64 === 'string') {
        const bytes = Buffer.from(record.dataBase64, 'base64');
        if (!bytes.length || bytes.length > this.maxFileBytes) {
          throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
        }
        return { bytes, mimeType, filename };
      }
      if (typeof record.file === 'string' && record.file.trim()) {
        const filePath = record.file.startsWith('file://') ? fileURLToPath(record.file) : record.file;
        return this.readLocalFile(filePath, mimeType, filename, signal);
      }
    }

    throw new ActionNotDispatchedError(
      'QQ Bot media input must be a resolved media reference (e.g. drawing:<uuid>, voice:<uuid>), base64 string, or { file | dataBase64 } object.',
    );
  }

  private async readLocalFile(
    filePath: string,
    mimeType?: string,
    filename?: string,
    signal?: AbortSignal,
  ): Promise<LoadedUploadMedia> {
    let bytes: Buffer;
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size > this.maxFileBytes) throw new Error('limit');
      bytes = await readFile(filePath, { signal });
      if (!bytes.length || bytes.length > this.maxFileBytes) throw new Error('limit');
    } catch {
      signal?.throwIfAborted();
      throw new ActionNotDispatchedError('Cannot read local upload file, or it exceeds maxFileBytes.');
    }
    return {
      bytes,
      mimeType: mimeType ?? 'application/octet-stream',
      filename: filename ?? (basename(filePath) || 'upload.bin'),
    };
  }

  /**
   * Prepare audio bytes for QQ Bot voice delivery (`file_type: 3`).
   * - If bytes are already SILK, returns `{ fileType: 3, media }`.
   * - If `silkEncoder` argv is configured, invokes it shell-free (`shell: false`).
   * - Otherwise follows `nonSilkVoiceFallback` (`file` -> `file_type: 4` or `error` -> `ActionNotDispatchedError`).
   */
  async prepareVoiceUpload(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<{ fileType: 3 | 4; media: LoadedUploadMedia }> {
    const loaded = await this.loadMediaInput(input, signal);
    if (isSilkAudio(loaded.bytes)) {
      return { fileType: 3, media: loaded };
    }

    if (this.silkEncoder.length > 0) {
      const [cmd, ...rawArgs] = this.silkEncoder;
      const workDir = await mkdtemp(join(tmpdir(), 'qiuyue-qqbot-silk-'));
      try {
        const inputPath = join(workDir, loaded.filename || 'input.bin');
        const outputPath = join(workDir, 'output.silk');
        await writeFile(inputPath, loaded.bytes);
        const args = rawArgs.map(arg => arg.replaceAll('{input}', inputPath).replaceAll('{output}', outputPath));
        await execFileAsync(cmd!, args, {
          shell: false,
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
          signal,
        });
        const silkBytes = await readFile(outputPath);
        if (!silkBytes.length || silkBytes.length > this.maxFileBytes) {
          throw new Error('SILK encoder produced an empty or oversized output file.');
        }
        return {
          fileType: 3,
          media: { bytes: silkBytes, mimeType: 'audio/silk', filename: 'voice.silk' },
        };
      } catch (error) {
        signal?.throwIfAborted();
        if (this.nonSilkVoiceFallback === 'file') {
          return { fileType: 4, media: loaded };
        }
        throw new ActionNotDispatchedError(
          `QQ Bot SILK voice encoding failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (this.nonSilkVoiceFallback === 'file') {
      return { fileType: 4, media: loaded };
    }
    throw new ActionNotDispatchedError(
      'QQ Bot voice messages (file_type=3) require SILK audio. Supply SILK bytes, configure settings.silkEncoder, or set nonSilkVoiceFallback="file".',
    );
  }

  private buildUrl(spec: QqBotOperationSpec, args: Record<string, unknown>): { url: string; remaining: Record<string, unknown> } {
    const remaining: Record<string, unknown> = { ...args };
    let path = spec.path;
    for (const key of spec.pathParams ?? []) {
      const raw = remaining[key];
      delete remaining[key];
      if (typeof raw !== 'string' || !raw || raw.includes('/') || raw.includes('..') || raw.includes('\\')) {
        throw new ActionNotDispatchedError(`Invalid or missing QQ Bot path parameter: ${key}.`);
      }
      path = path.replace(`{${key}}`, encodeURIComponent(raw));
    }
    const query = new URLSearchParams();
    for (const key of spec.queryParams ?? []) {
      const raw = remaining[key];
      delete remaining[key];
      if (raw !== undefined && raw !== null) query.set(key, String(raw));
    }
    const qs = query.toString();
    return { url: `${this.base}${path}${qs ? `?${qs}` : ''}`, remaining };
  }

  async call(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) throw new ActionNotDispatchedError('QQ Bot request aborted before dispatch.');
    const spec = QQ_BOT_OPERATION_MAP.get(operation);
    if (!spec) throw new ActionNotDispatchedError(`Unknown QQ Bot REST operation: ${operation}.`);

    // Convenience two-step upload for sendGroupMessage / sendC2CMessage when media_ref is supplied.
    if (spec.groupOrC2CMessage && args.media_ref !== undefined && args.media === undefined) {
      const uploadOp = spec.groupOrC2CMessage === 'group' ? 'uploadGroupMedia' : 'uploadC2CMedia';
      const targetKey = spec.groupOrC2CMessage === 'group' ? 'group_openid' : 'openid';
      const targetVal = args[targetKey];
      const mediaRef = args.media_ref;
      let fileType = typeof args.media_file_type === 'number' ? args.media_file_type : undefined;
      const uploadArgs: Record<string, unknown> = {
        [targetKey]: targetVal,
        srv_send_msg: false,
      };
      if (typeof mediaRef === 'string' && /^https?:\/\//i.test(mediaRef.trim())) {
        uploadArgs.url = mediaRef.trim();
        uploadArgs.file_type = fileType ?? 1;
      } else {
        const loaded = await this.loadMediaInput(mediaRef, signal);
        uploadArgs.file_data = loaded.bytes.toString('base64');
        uploadArgs.file_type = fileType ?? inferQqFileType(loaded.mimeType, loaded.filename);
      }
      const uploaded = await this.call(uploadOp, uploadArgs, signal);
      const fileInfo = typeof uploaded?.file_info === 'string' ? uploaded.file_info : undefined;
      if (!fileInfo) {
        throw new NativeApiError(
          uploaded ?? { message: 'QQ Bot media upload did not return file_info.' },
          'QQ Bot media upload did not return file_info.',
          'failed',
        );
      }
      const nextArgs: Record<string, unknown> = { ...args, msg_type: 7, media: { file_info: fileInfo } };
      delete nextArgs.media_ref;
      delete nextArgs.media_file_type;
      return this.call(operation, nextArgs, signal);
    }

    const workingArgs: Record<string, unknown> = { ...args };
    delete workingArgs.media_ref;
    delete workingArgs.media_file_type;

    // Normalize file_data on uploadGroupMedia / uploadC2CMedia when given resolved media objects or file paths.
    if (spec.uploadMedia && workingArgs.file_data !== undefined && typeof workingArgs.file_data !== 'string') {
      const loaded = await this.loadMediaInput(workingArgs.file_data, signal);
      workingArgs.file_data = loaded.bytes.toString('base64');
    } else if (
      spec.uploadMedia
      && typeof workingArgs.file_data === 'string'
      && (workingArgs.file_data.startsWith('file://') || workingArgs.file_data.startsWith('/'))
    ) {
      const loaded = await this.loadMediaInput(workingArgs.file_data, signal);
      workingArgs.file_data = loaded.bytes.toString('base64');
    }

    if (spec.groupOrC2CMessage && workingArgs.msg_type === undefined) {
      workingArgs.msg_type = workingArgs.media !== undefined
        ? 7
        : workingArgs.markdown !== undefined
          ? 2
          : workingArgs.ark !== undefined
            ? 3
            : 0;
    }

    const { url, remaining } = this.buildUrl(spec, workingArgs);

    let body: BodyInit | undefined;
    let contentType: string | undefined;
    if (spec.multipartImage && remaining.file_image !== undefined) {
      const media = await this.loadMediaInput(remaining.file_image, signal);
      delete remaining.file_image;
      const form = new FormData();
      for (const [key, value] of Object.entries(remaining)) {
        if (value === undefined || value === null) continue;
        form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
      }
      form.append('file_image', new Blob([new Uint8Array(media.bytes)], { type: media.mimeType }), media.filename);
      body = form;
    } else if (spec.method !== 'GET' && spec.method !== 'DELETE' && Object.keys(remaining).length > 0) {
      contentType = 'application/json';
      body = JSON.stringify(remaining);
    } else if (spec.method === 'DELETE' && Object.keys(remaining).length > 0) {
      contentType = 'application/json';
      body = JSON.stringify(remaining);
    }

    return this.executeHttp(spec.method, url, body, contentType, signal, false);
  }

  private async executeHttp(
    method: string,
    url: string,
    body: BodyInit | undefined,
    contentType: string | undefined,
    signal: AbortSignal | undefined,
    retriedAuth: boolean,
  ): Promise<any> {
    if (signal?.aborted) throw new ActionNotDispatchedError('QQ Bot request aborted before dispatch.');
    const authorization = await this.options.tokenManager.authorizationHeader(signal, retriedAuth);
    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      Authorization: authorization,
      ...(contentType ? { 'Content-Type': contentType } : {}),
    };

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
    } catch {
      throw new NativeApiError(
        { message: 'QQ Bot transport failed; execution outcome is unknown.' },
        'QQ Bot transport failed; execution outcome is unknown.',
        'unknown',
      );
    }

    // 401 is a definite auth rejection before execution; refresh access token once safely.
    if (response.status === 401 && !retriedAuth) {
      await response.body?.cancel().catch(() => {});
      this.options.tokenManager.invalidate();
      return this.executeHttp(method, url, body, contentType, signal, true);
    }

    if (response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return { ok: true, status: 204 };
    }

    let rawText = '';
    try {
      const reader = response.body?.getReader();
      if (reader) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('Response exceeded maximum size.');
          }
          chunks.push(next.value);
        }
        rawText = Buffer.concat(chunks).toString('utf8');
      }
    } catch {
      throw new NativeApiError(
        { status: response.status, message: 'Failed while reading QQ Bot response; execution outcome is unknown.' },
        'Failed while reading QQ Bot response; execution outcome is unknown.',
        'unknown',
      );
    }

    let parsed: any;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText.slice(0, 1000) };
      }
    } else {
      parsed = { ok: response.ok, status: response.status };
    }

    if (!response.ok) {
      const outcome = DEFINITE_FAILURE_STATUSES.has(response.status) ? 'failed' : 'unknown';
      const detail = typeof parsed?.message === 'string'
        ? parsed.message
        : `QQ Bot API returned HTTP ${response.status}.`;
      throw new NativeApiError(
        { status: response.status, ...(typeof parsed === 'object' && parsed ? parsed : { message: detail }) },
        detail,
        outcome,
      );
    }

    return parsed;
  }

  async fetchAttachmentBytes(
    rawUrl: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ data: Uint8Array; mimeType: string } | undefined> {
    const safeUrl = safeQqBotAttachmentUrl(rawUrl, this.base);
    if (!safeUrl) return undefined;
    let response: Response;
    try {
      response = await this.fetcher(safeUrl, {
        method: 'GET',
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
    } catch {
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          return undefined;
        }
        chunks.push(next.value);
      }
    } catch {
      return undefined;
    }
    const rawType = response.headers.get('content-type') ?? 'application/octet-stream';
    const mimeType = rawType.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream';
    return { data: Buffer.concat(chunks), mimeType };
  }
}

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { ActionNotDispatchedError, NativeApiError } from '../../src/app-sdk.js';
import { validateHttpUrl, type QqBotTokenManager } from './auth.js';
import { QQ_BOT_OPERATION_MAP, type QqBotOperationSpec } from './catalog.js';

const execFileAsync = promisify(execFile);

const USER_AGENT = 'QiuyueOS-QQBot/1.0.0';
const MAX_RESPONSE_BYTES = 32_000_000;
const DEFINITE_FAILURE_STATUSES = new Set([400, 401, 403, 404, 422]);
// Narrow Tencent QQ attachment CDN allowlist (including multimedia.nt.qq.com.cn).
const ALLOWED_QQ_CDN_HOSTS = /(^|\.)(qpic\.cn|qq\.com|nt\.qq\.com\.cn|myqcloud\.com|gtimg\.cn)$/;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DESTINATION_KEYS = ['group_openid', 'openid', 'channel_id', 'guild_id'] as const;

const SILK_MAGIC_RAW = Buffer.from('#!SILK_V3', 'ascii');
const SILK_MAGIC_QQ = Buffer.from('\x02#!SILK_V3', 'ascii');

export function isSilkAudio(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SILK_MAGIC_RAW.byteLength) return false;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 16));
  return buf.subarray(0, SILK_MAGIC_RAW.byteLength).equals(SILK_MAGIC_RAW)
    || (buf.byteLength >= SILK_MAGIC_QQ.byteLength && buf.subarray(0, SILK_MAGIC_QQ.byteLength).equals(SILK_MAGIC_QQ));
}

export function stripLeadingBotMention(content: string, botIds: readonly string[]): string {
  const cleanedIds = [...new Set(botIds.map(id => id.trim()).filter(Boolean))];
  if (!cleanedIds.length || !content) return content.trim();
  const alternation = cleanedIds.map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(`^(?:\\s*<@!?(?:${alternation})>\\s*)+`);
  return content.replace(pattern, '').trim();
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

export interface QqBotParsedAttachment {
  readonly kind: 'image' | 'audio' | 'video' | 'document' | 'file';
  readonly name: string;
  readonly mimeType: string;
  readonly url?: string;
  readonly imageIndex?: number;
  readonly mediaIndex?: number;
  readonly size?: number;
  readonly rawUrl?: string;
}

/**
 * Single canonical attachment classifier and indexer shared by chat record formatting,
 * `ctx.images`, and `ctx.media` so numbered indices in records always match media hooks 1-to-1.
 */
export function extractQqBotAttachments(attachments: unknown, apiBaseUrl?: string): QqBotParsedAttachment[] {
  if (!Array.isArray(attachments)) return [];
  const out: QqBotParsedAttachment[] = [];
  let nextImageIdx = 0;
  let nextMediaIdx = 0;

  for (const att of attachments.slice(0, 10)) {
    if (!att || typeof att !== 'object') continue;
    const rawType = typeof (att as any).content_type === 'string'
      ? (att as any).content_type.split(';')[0]!.trim().toLowerCase()
      : '';
    const name = typeof (att as any).filename === 'string' && (att as any).filename.trim()
      ? (att as any).filename.trim()
      : 'file';
    const lowerName = name.toLowerCase();
    const size = typeof (att as any).size === 'number' && Number.isFinite((att as any).size)
      ? (att as any).size
      : undefined;
    const rawUrl = typeof (att as any).url === 'string' ? (att as any).url : undefined;

    if (IMAGE_MIMES.has(rawType)) {
      const url = safeQqBotAttachmentUrl(rawUrl, apiBaseUrl);
      out.push({
        kind: 'image',
        name,
        mimeType: rawType,
        ...(url ? { url, imageIndex: nextImageIdx++ } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(rawUrl ? { rawUrl } : {}),
      });
      continue;
    }

    const isSilkOrAmr = rawType.includes('silk') || rawType.includes('amr') || lowerName.endsWith('.silk') || lowerName.endsWith('.amr');
    if (rawType.startsWith('audio/') || isSilkOrAmr) {
      // Prefer Tencent's optional transcoded WAV URL when present so SILK voice clips can still be heard natively.
      const wavUrl = safeQqBotAttachmentUrl((att as any).voice_wav_url, apiBaseUrl);
      if (wavUrl) {
        out.push({
          kind: 'audio',
          name,
          mimeType: 'audio/wav',
          url: wavUrl,
          mediaIndex: nextMediaIdx++,
          ...(size !== undefined ? { size } : {}),
          ...(rawUrl ? { rawUrl } : {}),
        });
      } else if (!isSilkOrAmr) {
        const url = safeQqBotAttachmentUrl(rawUrl, apiBaseUrl);
        out.push({
          kind: 'audio',
          name,
          mimeType: rawType || 'audio/mpeg',
          ...(url ? { url, mediaIndex: nextMediaIdx++ } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(rawUrl ? { rawUrl } : {}),
        });
      } else {
        out.push({
          kind: 'audio',
          name,
          mimeType: rawType || 'audio/silk',
          ...(size !== undefined ? { size } : {}),
          ...(rawUrl ? { rawUrl } : {}),
        });
      }
      continue;
    }

    if (rawType.startsWith('video/')) {
      const url = safeQqBotAttachmentUrl(rawUrl, apiBaseUrl);
      out.push({
        kind: 'video',
        name,
        mimeType: rawType,
        ...(url ? { url, mediaIndex: nextMediaIdx++ } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(rawUrl ? { rawUrl } : {}),
      });
      continue;
    }

    if (rawType === 'application/pdf') {
      const url = safeQqBotAttachmentUrl(rawUrl, apiBaseUrl);
      out.push({
        kind: 'document',
        name,
        mimeType: rawType,
        ...(url ? { url, mediaIndex: nextMediaIdx++ } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(rawUrl ? { rawUrl } : {}),
      });
      continue;
    }

    out.push({
      kind: 'file',
      name,
      mimeType: rawType || 'application/octet-stream',
      ...(size !== undefined ? { size } : {}),
      ...(rawUrl ? { rawUrl } : {}),
    });
  }

  return out;
}

export function assertNoConflictingDestinationFields(
  spec: QqBotOperationSpec,
  args: Record<string, unknown>,
): void {
  const allowedProps = (spec.inputSchema.properties ?? {}) as Record<string, unknown>;
  for (const key of DESTINATION_KEYS) {
    if (args[key] !== undefined && !Object.hasOwn(allowedProps, key)) {
      throw new ActionNotDispatchedError(
        `Unexpected destination parameter "${key}" for QQ Bot operation "${spec.name}".`,
      );
    }
  }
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

export function inferMimeFromBytes(bytes: Uint8Array): string {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 6) {
    const head6 = Buffer.from(bytes.buffer, bytes.byteOffset, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  }
  if (bytes.byteLength >= 12) {
    const riff = Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString('ascii');
    const webp = Buffer.from(bytes.buffer, bytes.byteOffset + 8, 4).toString('ascii');
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
    const ftyp = Buffer.from(bytes.buffer, bytes.byteOffset + 4, 4).toString('ascii');
    if (ftyp === 'ftyp') return 'video/mp4';
  }
  if (isSilkAudio(bytes)) return 'audio/silk';
  if (bytes.byteLength >= 5 && Buffer.from(bytes.buffer, bytes.byteOffset, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  return 'application/octet-stream';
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
  if (mime === 'application/pdf') return 'document.pdf';
  return 'file.bin';
}

function decodeStrictBase64(raw: string, maxBytes: number): Buffer {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ActionNotDispatchedError('QQ Bot media payload must be valid base64 data.');
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0);
  if (estimatedBytes <= 0 || estimatedBytes > maxBytes) {
    throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
  }
  const bytes = Buffer.from(cleaned, 'base64');
  if (!bytes.length || bytes.length > maxBytes) {
    throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
  }
  return bytes;
}

function validateRemoteMediaUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ActionNotDispatchedError('QQ Bot remote media url must be a non-empty HTTP/HTTPS URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new ActionNotDispatchedError('QQ Bot remote media url must be a valid HTTP/HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new ActionNotDispatchedError('QQ Bot remote media url must use http:// or https:// without embedded credentials.');
  }
  return parsed.href;
}

function sanitizeErrorReceipt(
  status: number,
  parsed: unknown,
  tokenManager: QqBotTokenManager,
): { receipt: Record<string, unknown>; detail: string } {
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
  const rawMessage = typeof obj?.message === 'string' && obj.message.trim()
    ? obj.message.trim()
    : `QQ Bot API returned HTTP ${status}.`;
  const detail = tokenManager.redactSecrets(rawMessage).slice(0, 400);

  const receipt: Record<string, unknown> = { status, message: detail };
  for (const key of ['code', 'err_code', 'trace_id', 'ret'] as const) {
    const val = obj?.[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      receipt[key] = val;
    } else if (typeof val === 'string' && val.trim()) {
      receipt[key] = tokenManager.redactSecrets(val.trim()).slice(0, 128);
    }
  }
  return { receipt, detail };
}

export interface QqBotRestClientOptions {
  readonly apiBaseUrl: string;
  readonly tokenManager: QqBotTokenManager;
  readonly fetcher?: typeof fetch;
  readonly maxFileBytes?: number;
  readonly silkEncoder?: readonly string[];
  readonly nonSilkVoiceFallback?: 'file' | 'error';
  readonly authorizeUpload?: (uploadOp: 'uploadGroupMedia' | 'uploadC2CMedia') => void;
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

  /**
   * Decode validated inline or host-resolved media bytes.
   * Deliberately NEVER reads arbitrary local filesystem paths from model-facing parameters.
   */
  loadMediaInput(input: unknown, opts?: { allowBareBase64?: boolean }): LoadedUploadMedia {
    if (input instanceof Uint8Array) {
      const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
      if (!bytes.length || bytes.length > this.maxFileBytes) {
        throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
      }
      const mimeType = inferMimeFromBytes(bytes);
      return { bytes, mimeType, filename: defaultFilenameForMime(mimeType) };
    }

    if (typeof input === 'string') {
      const trimmed = input.trim();
      if (!trimmed) throw new ActionNotDispatchedError('QQ Bot media input cannot be empty.');
      if (trimmed.startsWith('base64://')) {
        const bytes = decodeStrictBase64(trimmed.slice('base64://'.length), this.maxFileBytes);
        const mimeType = inferMimeFromBytes(bytes);
        return { bytes, mimeType, filename: defaultFilenameForMime(mimeType) };
      }
      if (/^data:/i.test(trimmed)) {
        const dataUri = /^data:([^;,]+)?(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
        if (!dataUri) {
          throw new ActionNotDispatchedError('Invalid data URI for QQ Bot media upload (expected data:<mime>;base64,...).');
        }
        const bytes = decodeStrictBase64(dataUri[2]!, this.maxFileBytes);
        const rawMime = dataUri[1]?.trim().toLowerCase();
        const mimeType = rawMime && rawMime !== 'application/octet-stream' ? rawMime : inferMimeFromBytes(bytes);
        return { bytes, mimeType, filename: defaultFilenameForMime(mimeType) };
      }
      if (opts?.allowBareBase64 && !/^(?:file|https?):\/\//i.test(trimmed)) {
        const bytes = decodeStrictBase64(trimmed, this.maxFileBytes);
        const mimeType = inferMimeFromBytes(bytes);
        return { bytes, mimeType, filename: defaultFilenameForMime(mimeType) };
      }
      throw new ActionNotDispatchedError(
        'QQ Bot media input must be a host-resolved media reference (e.g. drawing:<uuid>, voice:<uuid>) or an inline data:<mime>;base64,... URI; arbitrary local file paths are not allowed.',
      );
    }

    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const record = input as Record<string, unknown>;
      const hintedMime = typeof record.mimeType === 'string' && record.mimeType.trim()
        ? record.mimeType.trim()
        : typeof record.contentType === 'string' && record.contentType.trim()
          ? record.contentType.trim()
          : undefined;

      if (record.data instanceof Uint8Array) {
        const bytes = Buffer.from(record.data.buffer, record.data.byteOffset, record.data.byteLength);
        if (!bytes.length || bytes.length > this.maxFileBytes) {
          throw new ActionNotDispatchedError('Upload media is empty or exceeds maxFileBytes.');
        }
        const mimeType = hintedMime ?? inferMimeFromBytes(bytes);
        const filename = typeof record.filename === 'string' && record.filename.trim()
          ? basename(record.filename.trim())
          : defaultFilenameForMime(mimeType);
        return { bytes, mimeType, filename };
      }
      if (typeof record.dataBase64 === 'string') {
        const bytes = decodeStrictBase64(record.dataBase64, this.maxFileBytes);
        const mimeType = hintedMime ?? inferMimeFromBytes(bytes);
        const filename = typeof record.filename === 'string' && record.filename.trim()
          ? basename(record.filename.trim())
          : defaultFilenameForMime(mimeType);
        return { bytes, mimeType, filename };
      }
    }

    throw new ActionNotDispatchedError(
      'QQ Bot media input must be a host-resolved media reference (e.g. drawing:<uuid>, voice:<uuid>) or inline base64 data.',
    );
  }

  /** Build upload arguments for a Group/C2C `media_ref` convenience send (strictly pre-dispatch). */
  buildMediaRefUploadArgs(
    kind: 'group' | 'c2c',
    targetId: unknown,
    mediaRef: unknown,
    explicitFileType?: unknown,
  ): Record<string, unknown> {
    const targetKey = kind === 'group' ? 'group_openid' : 'openid';
    const fileType = typeof explicitFileType === 'number' && Number.isSafeInteger(explicitFileType)
      ? explicitFileType
      : undefined;
    const uploadArgs: Record<string, unknown> = {
      [targetKey]: targetId,
      srv_send_msg: false,
    };
    if (typeof mediaRef === 'string' && /^https?:\/\//i.test(mediaRef.trim())) {
      uploadArgs.url = validateRemoteMediaUrl(mediaRef);
      uploadArgs.file_type = fileType ?? 1;
    } else {
      const loaded = this.loadMediaInput(mediaRef, { allowBareBase64: false });
      uploadArgs.file_data = loaded.bytes.toString('base64');
      uploadArgs.file_type = fileType ?? inferQqFileType(loaded.mimeType, loaded.filename);
    }
    return uploadArgs;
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
    const loaded = this.loadMediaInput(input, { allowBareBase64: false });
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
          throw Object.assign(new Error('empty_or_oversized'), { qqSafeReason: 'encoder produced an empty or oversized output file' });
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
        const err = error as { code?: string | number; signal?: string; killed?: boolean; qqSafeReason?: string };
        const summary = err?.qqSafeReason
          ?? (err?.killed
            ? 'encoder timed out'
            : `encoder exited with ${err?.code !== undefined ? `code ${String(err.code)}` : 'an error'}${err?.signal ? ` (signal ${err.signal})` : ''}`);
        throw new ActionNotDispatchedError(`QQ Bot SILK voice encoding failed: ${summary}.`);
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
    assertNoConflictingDestinationFields(spec, args);

    // Fallback two-step upload if caller invokes client.call directly with media_ref.
    if (spec.groupOrC2CMessage && args.media_ref !== undefined && args.media === undefined) {
      const uploadOp = spec.groupOrC2CMessage === 'group' ? 'uploadGroupMedia' : 'uploadC2CMedia';
      this.options.authorizeUpload?.(uploadOp);
      const targetKey = spec.groupOrC2CMessage === 'group' ? 'group_openid' : 'openid';
      const uploadArgs = this.buildMediaRefUploadArgs(
        spec.groupOrC2CMessage,
        args[targetKey],
        args.media_ref,
        args.media_file_type,
      );
      const uploaded = await this.call(uploadOp, uploadArgs, signal);
      const fileInfo = typeof uploaded?.file_info === 'string' && uploaded.file_info.trim()
        ? uploaded.file_info.trim()
        : undefined;
      if (!fileInfo) {
        throw new NativeApiError(
          { message: 'QQ Bot media upload completed without file_info; outcome is unknown.' },
          'QQ Bot media upload completed without file_info; outcome is unknown.',
          'unknown',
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

    // Validate uploadGroupMedia / uploadC2CMedia media inputs and serialize bare base64.
    if (spec.uploadMedia) {
      const hasUrl = workingArgs.url !== undefined && workingArgs.url !== null && String(workingArgs.url).trim() !== '';
      const hasFileData = workingArgs.file_data !== undefined && workingArgs.file_data !== null && workingArgs.file_data !== '';
      if (hasUrl && hasFileData) {
        throw new ActionNotDispatchedError(`${operation} requires either url or file_data, not both.`);
      }
      if (!hasUrl && !hasFileData) {
        throw new ActionNotDispatchedError(`${operation} requires either url or file_data.`);
      }
      if (hasUrl) {
        workingArgs.url = validateRemoteMediaUrl(workingArgs.url);
        delete workingArgs.file_data;
      } else {
        const loaded = this.loadMediaInput(workingArgs.file_data, { allowBareBase64: true });
        workingArgs.file_data = loaded.bytes.toString('base64');
        delete workingArgs.url;
      }
    }

    if (spec.groupOrC2CMessage && workingArgs.msg_type === undefined) {
      workingArgs.msg_type = workingArgs.media !== undefined
        ? 7
        : workingArgs.markdown !== undefined
          ? 2
          : workingArgs.ark !== undefined
            ? 3
            : workingArgs.embed !== undefined
              ? 4
              : 0;
    }

    const expectDirectUploadSendReceipt = Boolean(spec.uploadMedia && workingArgs.srv_send_msg === true);
    const { url, remaining } = this.buildUrl(spec, workingArgs);

    let body: BodyInit | undefined;
    let contentType: string | undefined;
    if (spec.multipartImage && remaining.file_image !== undefined) {
      const media = this.loadMediaInput(remaining.file_image, { allowBareBase64: false });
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

    return this.executeHttp(spec, url, body, contentType, signal, false, expectDirectUploadSendReceipt);
  }

  private async executeHttp(
    spec: QqBotOperationSpec,
    url: string,
    body: BodyInit | undefined,
    contentType: string | undefined,
    signal: AbortSignal | undefined,
    retriedAuth: boolean,
    expectDirectUploadSendReceipt: boolean,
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
        method: spec.method,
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

    // 401 is a definite auth rejection before execution; refresh OAuth2 token once safely (never retry fixed credentials).
    if (response.status === 401 && !retriedAuth && this.options.tokenManager.supportsRefresh) {
      await response.body?.cancel().catch(() => {});
      this.options.tokenManager.invalidate();
      return this.executeHttp(spec, url, body, contentType, signal, true, expectDirectUploadSendReceipt);
    }

    const requiresMessageReceipt = Boolean(spec.groupOrC2CMessage || spec.guildMessage);
    const requiresUploadReceipt = Boolean(spec.uploadMedia);

    if (response.status === 204) {
      await response.body?.cancel().catch(() => {});
      if (requiresMessageReceipt || requiresUploadReceipt) {
        throw new NativeApiError(
          { status: 204, message: `QQ Bot ${spec.name} returned HTTP 204 without a confirmation receipt; outcome is unknown.` },
          `QQ Bot ${spec.name} returned HTTP 204 without a confirmation receipt; outcome is unknown.`,
          'unknown',
        );
      }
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
    let jsonValid = true;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        jsonValid = false;
        parsed = undefined;
      }
    } else {
      parsed = { ok: response.ok, status: response.status };
    }

    if (!response.ok) {
      const outcome = DEFINITE_FAILURE_STATUSES.has(response.status) ? 'failed' : 'unknown';
      const { receipt, detail } = sanitizeErrorReceipt(response.status, parsed, this.options.tokenManager);
      throw new NativeApiError(receipt, detail, outcome);
    }

    if (rawText && !jsonValid) {
      const msg = `QQ Bot ${spec.name} returned a non-JSON HTTP ${response.status} response; outcome is unknown.`;
      throw new NativeApiError({ status: response.status, message: msg }, msg, spec.readOnly ? 'failed' : 'unknown');
    }

    if (requiresMessageReceipt) {
      const msgId = parsed && typeof parsed === 'object' && typeof parsed.id === 'string' ? parsed.id.trim() : '';
      if (response.status === 202 || !msgId) {
        const msg = `QQ Bot ${spec.name} returned HTTP ${response.status} without a message id receipt; delivery outcome is unknown.`;
        throw new NativeApiError({ status: response.status, message: msg }, msg, 'unknown');
      }
    }

    if (requiresUploadReceipt) {
      const validReceipt = expectDirectUploadSendReceipt
        ? Boolean(parsed && typeof parsed === 'object' && typeof parsed.id === 'string' && parsed.id.trim())
        : Boolean(parsed && typeof parsed === 'object' && typeof parsed.file_info === 'string' && parsed.file_info.trim());
      if (response.status === 202 || !validReceipt) {
        const msg = `QQ Bot ${spec.name} returned HTTP ${response.status} without a valid upload receipt; outcome is unknown.`;
        throw new NativeApiError({ status: response.status, message: msg }, msg, 'unknown');
      }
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

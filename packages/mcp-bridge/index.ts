import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import {
  ActionNotDispatchedError,
  NativeApiError,
  defineApp,
  errorText,
  isActionNotDispatched,
  isNativeApiError,
  type AppCall,
  type AppContext,
  type AppDeclarativeViewData,
  type AppDeclarativeViewItem,
  type AppManifest,
  type AppQuota,
  type AppQuotaStatus,
} from '../../src/app-sdk.js';
import manifestJson from './app.json' with { type: 'json' };

const manifest = manifestJson as AppManifest;

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MiB hard cap per HTTP response / stdio line
export const MAX_RETURN_TEXT_CHARS = 8_000;
export const MAX_STORED_TEXT_CHARS = 200_000;
const MAX_TOOL_PAGES = 20;
const MAX_CACHED_TOOLS = 500;
const MAX_RECENT_CALLS = 100;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const STDIO_DISPOSE_GRACE_MS = 1_500;
const STDIO_KILL_WAIT_MS = 500;
const MAX_STDERR_CHARS = 2_048;

export type McpTransportKind = 'http' | 'stdio';

export interface McpBridgeSettings {
  transport: McpTransportKind;
  endpoint: string;
  allowLocalEndpoint: boolean;
  command: string;
  args: string[];
  allowTools: string[];
  denyTools: string[];
  readOnlyTools: string[];
  /** Omit for compatibility. For desktop, clipboard and file servers restrict both this and readOnlyTools. */
  allowedResourceUriPrefixes?: string[];
  trustReadOnlyHint: boolean;
  passCredentialEnvToStdio: boolean;
  timeoutMs: number;
  requestsPerDay: number;
  apiKeyEnv?: string;
}

export interface CachedMcpTool {
  name: string;
  description: string;
  readOnlyHint: boolean;
  inputSchema: Record<string, unknown>;
}

export interface CachedMcpToolsState {
  updatedAt: number;
  serverName?: string;
  serverVersion?: string;
  tools: CachedMcpTool[];
}

export interface RecentMcpCall {
  id: string;
  tool: string;
  mode: 'read' | 'action';
  status: 'success' | 'failed' | 'unknown';
  at: number;
  actionId?: string;
  sourceId?: string;
  reused?: boolean;
  isError?: boolean;
  preview?: string;
  error?: string;
}

export interface McpBridgeViewData extends AppDeclarativeViewData {
  transport: McpTransportKind;
  tools: { name: string; description: string; readOnly: boolean }[];
  recentCalls: RecentMcpCall[];
  toolsUpdatedAt?: string;
}

export type HostLookup = (hostname: string, options: { all: true }) => Promise<{ address: string; family: number }[]>;

export interface McpBridgeServiceOptions {
  fetcher?: typeof fetch;
  lookupHost?: HostLookup;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

interface FormattedMcpContent {
  isError: boolean;
  text: string;
  content: unknown[];
  structuredContent?: unknown;
  truncated: boolean;
  totalChars: number;
  note?: string;
}

const DEFINITE_JSONRPC_FAILURE_CODES = new Set([-32700, -32600, -32601, -32602]);
const DEFINITE_HTTP_FAILURE_STATUSES = new Set([400, 401, 403, 404, 405, 422]);
const SAFE_STDIO_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  'NODE_ENV',
  'NO_COLOR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
];
const WINDOWS_STDIO_ENV_KEYS: readonly string[] = ['SYSTEMROOT', 'COMSPEC', 'PATHEXT'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MIN_SCRUB_SECRET_LENGTH = 4;

function normalizedSecret(secret: string | undefined): string | undefined {
  const trimmed = secret?.trim();
  return trimmed && trimmed.length >= MIN_SCRUB_SECRET_LENGTH ? trimmed : undefined;
}

function secretNeedles(secret: string | undefined): readonly string[] {
  const needle = normalizedSecret(secret);
  if (!needle) return [];
  const escaped = JSON.stringify(needle).slice(1, -1);
  return escaped !== needle ? [escaped, needle] : [needle];
}

function scrubSecretText(message: string, secret: string | undefined): string {
  let clean = message;
  for (const needle of secretNeedles(secret)) {
    clean = clean.replaceAll(needle, '<REDACTED>');
  }
  return clean;
}

function scrubSecret(message: string, secret: string | undefined, maxChars = 400): string {
  const clean = scrubSecretText(message, secret);
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
}

// Upstream diagnostics may contain credentials unrelated to this bridge's configured secret.
// Keep these rules out of successful tool results and input schemas.
const headerName = '(?:set-)?cookie|(?:proxy-)?authorization|(?:www|proxy)-authenticate|(?:x-)?api-key|x-(?:auth|access|session)-token';
const credentialName = 'api[_-]?key|(?:(?:access|refresh|auth|session)[_-]?)?token|password|secret';
const sensitiveName = new RegExp(`^(?:${headerName}|${credentialName})$`, 'i');
const authScheme = String.raw`(?:Bearer|Basic|Digest)[ \t]+`;
// Include folded continuations but keep a following, possibly indented header.
const headerValue = String.raw`[^\r\n]*(?:\r?\n[ \t](?![ \t]*[\w-]+[ \t]*:)[^\r\n]*)*`;
const quotedString = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)`;
const credentialValue = String.raw`(?:${authScheme}${headerValue}|${quotedString}|'(?:[^'\\\r\n]|\\.)*'?|[\[{][^\r\n]*|[^\s,;&]+)`;
// Match in source order so that braces and quotes within a credential are
// consumed with it, and headers inside a JSON fragment are handled structurally.
const diagnosticTokens = [
  String.raw`(?<header>\b(?:(?:${headerName})["']?[ \t]*[:=][ \t]*(?:${authScheme})?|${authScheme}))${headerValue}`,
  String.raw`(?<credential>\b(?:${credentialName})["']?[ \t]*[:=][ \t]*)${credentialValue}`,
  String.raw`(?<userinfo>:\/\/)[^/\s@]+@`,
  // Bare pairs can arrive without an enclosing array. Exclude a following HAR property ("Cookie","value":...).
  String.raw`(?<pair>"(?:${headerName}|${credentialName})"\s*[:,=]\s*|"val(?:ue)?"\s*:\s*)${quotedString}(?!\s*:)`,
  String.raw`(?<encoded>(?="\s*(?:[\[{]|\\"))${quotedString})`,
  String.raw`(?<json>[\[{])\s*["\[{]`,
].join('|');

// If the server clipped a JSON fragment, parse only through its last complete
// member. Never emit part of a string whose key or HAR name may be missing.
function diagnosticFragment(text: string, start: number) {
  const closers: string[] = [];
  let quoted = false, readingKey = false, end = start;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') {
        quoted = false;
        if (!readingKey) end = i + 1;
      }
    } else if (char === '"') quoted = true;
    else if (char === ':') readingKey = false;
    else if (char === ',') {
      readingKey = closers.at(-1) === '}';
      end = i;
    } else if (char === '[' || char === '{') {
      if (closers.length >= 32) return;
      readingKey = char === '{';
      closers.push(readingKey ? '}' : ']');
      end = i + 1;
    } else if (char === ']' || char === '}') {
      if (closers.pop() !== char) return;
      end = i + 1;
      if (!closers.length) return { json: text.slice(start, end), end, clipped: false };
    }
  }
  return { json: text.slice(start, end) + closers.reverse().join(''), end: text.length, clipped: true };
}

function redactDiagnosticText(text: string, depth = 0): string {
  const tokens = new RegExp(diagnosticTokens, 'gi');
  let cursor = 0, result = '';
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    result += text.slice(cursor, match.index);
    const { header, credential, userinfo, pair, encoded } = match.groups!;
    if (header || credential) result += (header || credential) + '<REDACTED>';
    else if (userinfo) result += '://<REDACTED>@';
    else if (pair) result += pair + '"<REDACTED>"';
    else {
      const fragment = encoded
        ? { json: encoded, end: tokens.lastIndex, clipped: false }
        : diagnosticFragment(text, match.index);
      if (!fragment) return result + '<TRUNCATED>';
      let value: unknown;
      try { value = JSON.parse(fragment.json); }
      catch { return result + '<TRUNCATED>'; }
      const clean = redactDiagnosticValue(value, depth + 1, fragment.clipped);
      result += JSON.stringify(clean) + (fragment.clipped ? '…' : '');
      tokens.lastIndex = fragment.end;
    }
    cursor = tokens.lastIndex;
  }
  return result + text.slice(cursor);
}

function isSensitiveName(value: unknown): boolean {
  return typeof value === 'string' && sensitiveName.test(value.trim());
}

function redactDiagnosticValue(value: unknown, depth = 0, clipped = false): unknown {
  if (depth > 8) return '<TRUNCATED>';
  if (typeof value === 'string') return redactDiagnosticText(value, depth);
  if (Array.isArray(value)) {
    // Fetch tuples and flat Node rawHeaders both put the value immediately after its name.
    return value.map((item, i) => isSensitiveName(value[i - 1]) ? '<REDACTED>' : redactDiagnosticValue(item, depth + 1, clipped));
  }
  if (!isPlainObject(value)) return value;
  // In a clipped HAR object the identifying name may come after the value.
  const entries = Object.entries(value);
  const names = entries.filter(([key]) => /^(?:name|key)$/i.test(key));
  const sensitive = names.some(([, name]) => isSensitiveName(name)) || (clipped && !names.length);
  return Object.fromEntries(entries.map(([key, item]) => {
    const hide = isSensitiveName(key) || (sensitive && /^(?:value|val)$/i.test(key));
    return [redactDiagnosticText(key, depth), hide ? '<REDACTED>' : redactDiagnosticValue(item, depth + 1, clipped)];
  }));
}

function containsSecret(value: string, secret: string | undefined): boolean {
  return secretNeedles(secret).some(needle => value.includes(needle));
}

function containsSecretValue(value: unknown, secret: string | undefined, seen = new Set<object>()): boolean {
  const needle = normalizedSecret(secret);
  if (needle === undefined || value === undefined || value === null) return false;
  if (typeof value === 'string') return containsSecret(value, needle);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === 'function') {
    try {
      if (containsSecretValue(maybeToJson.call(value), needle, seen)) return true;
    } catch {
      // Ignore toJSON errors and continue inspecting enumerable own entries below.
    }
  }
  if (Array.isArray(value)) {
    return value.some(item => containsSecretValue(item, needle, seen));
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (containsSecret(key, needle) || containsSecretValue(item, needle, seen)) return true;
  }
  return false;
}

function assertValidMcpCallResult(rawResult: unknown): Record<string, unknown> & { content: unknown[] } {
  if (!isPlainObject(rawResult) || !Array.isArray(rawResult.content)) {
    throw new Error('MCP server returned a malformed tools/call result (expected an object with a content array).');
  }
  if (rawResult.isError !== undefined && typeof rawResult.isError !== 'boolean') {
    throw new Error('MCP server returned a malformed tools/call result (isError must be a boolean).');
  }
  for (const block of rawResult.content) {
    if (!isPlainObject(block) || typeof block.type !== 'string' || block.type.length === 0) {
      throw new Error('MCP server returned a malformed tools/call result (each content entry must be an object with a non-empty type).');
    }
  }
  return rawResult as Record<string, unknown> & { content: unknown[] };
}

function rethrowScrubbedError(error: unknown, secret: string | undefined): never {
  const needle = normalizedSecret(secret);
  if (!needle) throw error;
  const rawMessage = errorText(error);
  const hasSecretInMessage = rawMessage.includes(needle);
  if (isActionNotDispatched(error)) {
    if (hasSecretInMessage) {
      throw new ActionNotDispatchedError(scrubSecret(rawMessage, needle));
    }
    throw error;
  }
  if (isNativeApiError(error)) {
    const hasSecretInResponse = containsSecretValue(error.response, needle);
    if (hasSecretInMessage || hasSecretInResponse) {
      let outcome: 'failed' | 'unknown' = 'unknown';
      try {
        if (error.definitelyFailed() === true) outcome = 'failed';
      } catch {
        outcome = 'unknown';
      }
      throw new NativeApiError(
        hasSecretInResponse ? scrubSecretValue(error.response, needle) : error.response,
        hasSecretInMessage ? scrubSecret(rawMessage, needle) : rawMessage,
        outcome,
      );
    }
    throw error;
  }
  if (hasSecretInMessage) {
    throw new Error(scrubSecret(rawMessage, needle));
  }
  throw error;
}

function parseIpv6Groups(address: string): number[] | undefined {
  const clean = address.split('%', 1)[0]!.toLowerCase();
  const doubleColon = clean.indexOf('::');
  if (doubleColon !== -1 && clean.indexOf('::', doubleColon + 2) !== -1) return undefined;

  const expandHalf = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return undefined;
        const [a = 0, b = 0, c = 0, d = 0] = token.split('.').map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColon === -1) {
    const groups = expandHalf(clean);
    return groups && groups.length === 8 ? groups : undefined;
  }
  const left = expandHalf(clean.slice(0, doubleColon));
  const right = expandHalf(clean.slice(doubleColon + 2));
  if (!left || !right || left.length + right.length >= 8) return undefined;
  const fill = 8 - left.length - right.length;
  return [...left, ...Array<number>(fill).fill(0), ...right];
}

function embeddedIpv4(groups: readonly number[]): string | undefined {
  const toV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return toV4(groups[6]!, groups[7]!);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) {
    return toV4(groups[6]!, groups[7]!);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    return toV4(groups[6]!, groups[7]!);
  }
  // ::/96 deprecated IPv4-compatible (excluding :: and ::1)
  if (
    groups[0] === 0
    && groups[1] === 0
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0
    && (groups[6]! !== 0 || groups[7]! > 1)
  ) {
    return toV4(groups[6]!, groups[7]!);
  }
  return undefined;
}

function isLinkLocalOrBlockedAlways(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    // Always block unspecified (0.0.0.0/8), link-local / cloud metadata (169.254.0.0/16), and multicast/reserved (>=224).
    return a === 0 || (a === 169 && b === 254) || a >= 224;
  }
  if (isIP(address) === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return true;
    const allZero = groups.every(g => g === 0);
    // Always block unspecified (::), link-local (fe80::/10), and multicast (ff00::/8).
    if (allZero || (groups[0]! & 0xffc0) === 0xfe80 || (groups[0]! & 0xff00) === 0xff00) return true;
    const v4 = embeddedIpv4(groups);
    if (v4) return isLinkLocalOrBlockedAlways(v4);
    return false;
  }
  return true;
}

/** Return true only for globally routable public IPv4 or IPv6 addresses. */
export function isPublicIpAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return !(
      a === 0
      || a === 10
      || a === 127
      || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
      || (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return false;
    const first = groups[0]!;
    const second = groups[1]!;
    // Global unicast 2000::/3, excluding 2001:0::/23 (IETF protocol assignments), 2001:db8::/32 (docs), and 2002::/16 (6to4).
    if (first < 0x2000 || first > 0x3fff) return false;
    if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false;
    if (first === 0x2002) return false;
    return true;
  }
  return false;
}

/** Validate MCP HTTP endpoint syntax strictly (http/https only; no embedded credentials, query, or fragment). */
export function parseMcpEndpointUrl(endpoint: string): URL {
  const trimmed = endpoint.trim();
  if (!trimmed) {
    throw new ActionNotDispatchedError('mcp-bridge HTTP endpoint is not configured.');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ActionNotDispatchedError('mcp-bridge endpoint must be a valid http:// or https:// URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ActionNotDispatchedError(
      'mcp-bridge endpoint must use http:// or https:// without embedded credentials, query parameters, or fragments.',
    );
  }
  return url;
}

export interface ResolvedMcpEndpoint {
  url: URL;
  address: string;
  family: 4 | 6;
}

/** Resolve and verify the MCP HTTP endpoint against SSRF policy, returning a single pinned IP target to eliminate DNS rebinding. */
export async function resolveSafeMcpEndpoint(
  endpoint: string,
  allowLocalEndpoint: boolean,
  signal?: AbortSignal,
  lookupHost: HostLookup = lookup,
): Promise<ResolvedMcpEndpoint> {
  const url = parseMcpEndpointUrl(endpoint);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (signal?.aborted) {
    throw new ActionNotDispatchedError('MCP request aborted before dispatch.');
  }
  let addresses: { address: string; family: number }[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    let onAbort: (() => void) | undefined;
    const aborted = signal
      ? new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new ActionNotDispatchedError('MCP request aborted before dispatch.'));
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : undefined;
    try {
      addresses = aborted
        ? await Promise.race([lookupHost(host, { all: true }), aborted])
        : await lookupHost(host, { all: true });
    } catch (error) {
      if (isActionNotDispatched(error)) throw error;
      throw new ActionNotDispatchedError(`mcp-bridge endpoint host "${host}" could not be resolved: ${errorText(error)}`);
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  if (signal?.aborted) {
    throw new ActionNotDispatchedError('MCP request aborted before dispatch.');
  }
  if (!addresses.length) {
    throw new ActionNotDispatchedError(`mcp-bridge endpoint host "${host}" resolved to no IP addresses.`);
  }
  let pinned: { address: string; family: 4 | 6 } | undefined;
  for (const item of addresses) {
    if (isLinkLocalOrBlockedAlways(item.address)) {
      throw new ActionNotDispatchedError(
        'mcp-bridge cannot access link-local, cloud metadata, unspecified, or reserved IP addresses.',
      );
    }
    if (!allowLocalEndpoint && !isPublicIpAddress(item.address)) {
      throw new ActionNotDispatchedError(
        'mcp-bridge endpoint resolves to a loopback or private network address; enable allowLocalEndpoint explicitly for local MCP servers.',
      );
    }
    const detected = isIP(item.address);
    const family = item.family === 4 || item.family === 6 ? item.family : detected;
    if (family !== 4 && family !== 6) {
      throw new ActionNotDispatchedError(`mcp-bridge endpoint host "${host}" resolved to an invalid IP address.`);
    }
    pinned ??= { address: item.address, family };
  }
  return { url, address: pinned!.address, family: pinned!.family };
}

/** Verify the MCP HTTP endpoint passes SSRF policy before dispatching any request or credential. */
export async function assertSafeMcpEndpointUrl(
  endpoint: string,
  allowLocalEndpoint: boolean,
  signal?: AbortSignal,
  lookupHost: HostLookup = lookup,
): Promise<URL> {
  const resolved = await resolveSafeMcpEndpoint(endpoint, allowLocalEndpoint, signal, lookupHost);
  return resolved.url;
}

/** Resolve optional Bearer credential environment variable name (`settings.apiKeyEnv`, fallback to `ctx.tokenEnv`). */
export function resolveMcpCredentialEnv(ctx: Pick<AppContext, 'tokenEnv'>, apiKeyEnv: unknown): string | undefined {
  const explicit = typeof apiKeyEnv === 'string' && apiKeyEnv.trim() ? apiKeyEnv.trim() : undefined;
  const fallback = typeof ctx.tokenEnv === 'string' && ctx.tokenEnv.trim() ? ctx.tokenEnv.trim() : undefined;
  return explicit ?? fallback;
}

/** Incremental SSE (`text/event-stream`) parser returning the matching JSON-RPC 2.0 response frame as soon as its event terminates. */
class SseJsonRpcParser {
  private buffer = '';
  private lastParseError: string | undefined;
  private readonly decoder = new TextDecoder('utf-8');

  constructor(private readonly expectedId: number) {}

  push(chunk: Uint8Array): JsonRpcResponse | undefined {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  finish(): JsonRpcResponse {
    this.buffer += this.decoder.decode();
    const matched = this.drain(true);
    if (matched) return matched;
    if (this.lastParseError) {
      throw new Error(`Malformed JSON inside MCP SSE stream: ${this.lastParseError}`);
    }
    throw new Error(`MCP SSE stream ended without a JSON-RPC response for request id ${this.expectedId}.`);
  }

  private drain(flush: boolean): JsonRpcResponse | undefined {
    const separator = /\r?\n\r?\n/g;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = separator.exec(this.buffer)) !== null) {
      const rawEvent = this.buffer.slice(cursor, match.index);
      cursor = match.index + match[0].length;
      const parsed = this.parseEvent(rawEvent);
      if (parsed) return parsed;
    }
    if (cursor > 0) {
      this.buffer = this.buffer.slice(cursor);
    }
    if (flush && this.buffer) {
      const rawEvent = this.buffer;
      this.buffer = '';
      return this.parseEvent(rawEvent);
    }
    return undefined;
  }

  private parseEvent(rawEvent: string): JsonRpcResponse | undefined {
    const dataLines: string[] = [];
    for (const line of rawEvent.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) {
        const value = line.slice(5);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }
    if (!dataLines.length) return undefined;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') return undefined;
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (isPlainObject(parsed) && parsed.id === this.expectedId && ('result' in parsed || 'error' in parsed)) {
        return parsed as JsonRpcResponse;
      }
    } catch (error) {
      this.lastParseError = errorText(error);
    }
    return undefined;
  }
}

/** Parse a Streamable HTTP `text/event-stream` response body to find the matching JSON-RPC 2.0 response frame. */
export function parseSseJsonRpcResponse(body: string, expectedId: number): JsonRpcResponse {
  const parser = new SseJsonRpcParser(expectedId);
  return parser.push(Buffer.from(body, 'utf8')) ?? parser.finish();
}

function scrubSecretValue(value: unknown, secret: string | undefined, depth = 0): unknown {
  if (typeof value === 'string') return scrubSecret(value, secret, 2_000);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 8) return '<TRUNCATED>';
  if (Array.isArray(value)) {
    return value.map(item => scrubSecretValue(item, secret, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[scrubSecret(key, secret, 200)] = scrubSecretValue(item, secret, depth + 1);
  }
  return out;
}

/** Losslessly scrub secrets from raw keys and strings without applying per-field length or depth truncation. */
function scrubSecretValueLossless(value: unknown, secret: string | undefined, seen = new Set<object>()): unknown {
  if (secretNeedles(secret).length === 0) return value;
  if (typeof value === 'string') return scrubSecretText(value, secret);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => scrubSecretValueLossless(item, secret, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[scrubSecretText(key, secret)] = scrubSecretValueLossless(item, secret, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function unwrapJsonRpcResponse(response: JsonRpcResponse, expectedId: number, secret: string | undefined): unknown {
  if (!isPlainObject(response)) {
    throw new Error('MCP server returned a non-object JSON-RPC response.');
  }
  if (response.jsonrpc !== '2.0') {
    throw new Error('MCP server returned a JSON-RPC response without jsonrpc "2.0".');
  }
  if (response.id !== expectedId) {
    throw new Error(`MCP server returned mismatched JSON-RPC id (expected ${expectedId}).`);
  }
  const hasError = response.error !== undefined && response.error !== null;
  const hasResult = Object.hasOwn(response, 'result') && response.result !== undefined;
  if (hasError && hasResult) {
    throw new Error('Malformed JSON-RPC response: contains both result and error.');
  }
  if (hasError) {
    if (
      !isPlainObject(response.error)
      || typeof response.error.code !== 'number'
      || !Number.isFinite(response.error.code)
      || typeof response.error.message !== 'string'
    ) {
      throw new Error('Malformed JSON-RPC response: error must be an object with numeric code and string message.');
    }
    const errObj = response.error as Record<string, unknown>;
    const code = errObj.code as number;
    const message = errObj.message as string;
    const rawMsg = message.trim() ? message : `JSON-RPC error ${code}`;
    const cleanMsg = scrubSecret(redactDiagnosticText(rawMsg), secret);
    const outcome: 'failed' | 'unknown' = DEFINITE_JSONRPC_FAILURE_CODES.has(code) ? 'failed' : 'unknown';
    const detail: Record<string, unknown> = { code, message: cleanMsg };
    if (errObj.data !== undefined) {
      detail.data = scrubSecretValue(redactDiagnosticValue(errObj.data), secret);
    }
    throw new NativeApiError(detail, `MCP JSON-RPC error (${code}): ${cleanMsg}`, outcome);
  }
  if (!hasResult) {
    throw new Error('Malformed JSON-RPC response: missing result and error.');
  }
  return response.result;
}

function normalizeSettings(raw: Readonly<Record<string, unknown>>): McpBridgeSettings {
  const transport: McpTransportKind = raw.transport === 'stdio' ? 'stdio' : 'http';
  const strArray = (value: unknown): string[] =>
    Array.isArray(value)
      ? [...new Set(value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean))]
      : [];
  const rawArgs = Array.isArray(raw.args)
    ? raw.args.filter((item): item is string => typeof item === 'string')
    : [];
  const timeoutMs =
    typeof raw.timeoutMs === 'number' && Number.isSafeInteger(raw.timeoutMs) && raw.timeoutMs >= 1000 && raw.timeoutMs <= 300_000
      ? raw.timeoutMs
      : 30_000;
  const requestsPerDay =
    typeof raw.requestsPerDay === 'number' && Number.isSafeInteger(raw.requestsPerDay) && raw.requestsPerDay >= 1 && raw.requestsPerDay <= 10_000
      ? raw.requestsPerDay
      : 200;

  const apiKeyEnv = typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim() ? raw.apiKeyEnv.trim() : undefined;

  return {
    transport,
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '',
    allowLocalEndpoint: raw.allowLocalEndpoint === true,
    command: typeof raw.command === 'string' ? raw.command.trim() : '',
    args: rawArgs,
    allowTools: strArray(raw.allowTools),
    denyTools: strArray(raw.denyTools),
    readOnlyTools: strArray(raw.readOnlyTools),
    ...(raw.allowedResourceUriPrefixes !== undefined
      ? { allowedResourceUriPrefixes: strArray(raw.allowedResourceUriPrefixes) }
      : {}),
    trustReadOnlyHint: raw.trustReadOnlyHint === true,
    passCredentialEnvToStdio: raw.passCredentialEnvToStdio === true,
    timeoutMs,
    requestsPerDay,
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
  };
}

function validateStdioCommandConfig(command: string, args: readonly string[]): void {
  if (!command.trim()) {
    throw new ActionNotDispatchedError('mcp-bridge stdio command is not configured.');
  }
  if (/[\0\r\n]/.test(command)) {
    throw new ActionNotDispatchedError('mcp-bridge stdio command must not contain null bytes or newlines.');
  }
  if (args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new ActionNotDispatchedError('mcp-bridge stdio args must be strings without null bytes.');
  }
}

interface McpRpcTransport {
  request(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal): Promise<unknown>;
  notify(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal): Promise<void>;
  isSessionActive(): boolean;
  sessionGeneration(): number;
  resetSession(): void;
  dispose(): Promise<void>;
}

interface HttpRpcResponse {
  status: number;
  header(name: string): string | undefined;
  readText(maxBytes: number, signal: AbortSignal): Promise<string>;
  readSse(expectedId: number, maxBytes: number, signal: AbortSignal): Promise<JsonRpcResponse>;
  close(): Promise<void>;
}

function wrapIncomingMessage(req: ClientRequest, res: IncomingMessage): HttpRpcResponse {
  res.pause();
  let closed = false;
  let ended = false;
  let earlyClosed = false;
  let intentionallyClosed = false;
  let hasStreamError = false;
  let streamError: unknown;

  const closeSync = () => {
    if (closed) return;
    closed = true;
    intentionallyClosed = true;
    if (!res.destroyed) res.destroy();
    if (!req.destroyed) req.destroy();
  };

  // Keep error/end/close listeners attached immediately so no microtask gap can drop events or leak unhandled 'error'.
  res.on('error', err => {
    if (intentionallyClosed) return;
    hasStreamError = true;
    streamError = err;
  });
  res.once('end', () => {
    ended = true;
  });
  res.once('close', () => {
    earlyClosed = true;
  });

  const consume = <T>(
    signal: AbortSignal,
    maxBytes: number,
    onChunk: (chunk: Uint8Array) => T | undefined,
    onEnd: () => T,
  ): Promise<T> => new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      closeSync();
      reject(new Error('MCP HTTP response stream timed out or aborted.'));
      return;
    }
    if (hasStreamError) {
      closeSync();
      reject(streamError);
      return;
    }
    if (ended) {
      try {
        resolve(onEnd());
      } catch (err) {
        reject(err);
      }
      return;
    }
    if (earlyClosed) {
      reject(new Error('MCP HTTP response stream closed prematurely before completion.'));
      return;
    }

    let settled = false;
    let total = 0;

    const cleanup = () => {
      res.off('data', handleData);
      res.off('end', handleEnd);
      res.off('close', handleClose);
      res.off('error', handleError);
      signal.removeEventListener('abort', handleAbort);
    };
    const succeed = (value: T, keepAlive: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!keepAlive) closeSync();
      resolve(value);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      closeSync();
      reject(err);
    };
    const handleAbort = () => {
      fail(new Error('MCP HTTP response stream timed out or aborted.'));
    };
    const handleError = (err: unknown) => {
      if (intentionallyClosed || settled) return;
      fail(signal.aborted ? new Error('MCP HTTP response stream timed out or aborted.') : err);
    };
    const handleData = (rawChunk: Buffer | string) => {
      if (settled) return;
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new Error(`MCP HTTP response exceeded the ${maxBytes} byte safety limit.`));
        return;
      }
      try {
        const result = onChunk(chunk);
        if (result !== undefined) {
          succeed(result, false);
        }
      } catch (err) {
        fail(err);
      }
    };
    const handleEnd = () => {
      ended = true;
      if (settled) return;
      try {
        succeed(onEnd(), true);
      } catch (err) {
        fail(err);
      }
    };
    const handleClose = () => {
      if (settled || ended || intentionallyClosed) return;
      fail(
        signal.aborted
          ? new Error('MCP HTTP response stream timed out or aborted.')
          : new Error('MCP HTTP response stream closed prematurely before completion.'),
      );
    };

    res.on('data', handleData);
    res.once('end', handleEnd);
    res.once('close', handleClose);
    res.on('error', handleError);
    signal.addEventListener('abort', handleAbort, { once: true });
    res.resume();
  });

  return {
    status: res.statusCode ?? 0,
    header: name => {
      const value = res.headers[name.toLowerCase()];
      return Array.isArray(value) ? value.join(', ') : value;
    },
    readText: (maxBytes, signal) => {
      const chunks: Uint8Array[] = [];
      return consume(
        signal,
        maxBytes,
        chunk => {
          chunks.push(chunk);
          return undefined;
        },
        () => Buffer.concat(chunks).toString('utf8'),
      );
    },
    readSse: (expectedId, maxBytes, signal) => {
      const parser = new SseJsonRpcParser(expectedId);
      return consume(signal, maxBytes, chunk => parser.push(chunk), () => parser.finish());
    },
    close: async () => {
      closeSync();
    },
  };
}

function wrapFetchResponse(response: Response): HttpRpcResponse {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const close = async () => {
    if (reader) {
      const active = reader;
      reader = undefined;
      await active.cancel().catch(() => {});
      try {
        active.releaseLock();
      } catch {
        // Reader lock already released.
      }
    } else {
      await response.body?.cancel().catch(() => {});
    }
  };

  const consume = async <T>(
    signal: AbortSignal,
    maxBytes: number,
    onChunk: (chunk: Uint8Array) => T | undefined,
    onEnd: () => T,
  ): Promise<T> => {
    if (signal.aborted) {
      await close();
      throw new Error('MCP HTTP response stream timed out or aborted.');
    }
    if (!response.body) {
      return onEnd();
    }
    reader = response.body.getReader();
    let total = 0;
    let abortReject: ((err: Error) => void) | undefined;
    const onAbort = () => {
      void close();
      abortReject?.(new Error('MCP HTTP response stream timed out or aborted.'));
    };
    const abortPromise = new Promise<never>((_resolve, reject) => {
      abortReject = reject;
      signal.addEventListener('abort', onAbort, { once: true });
    });
    abortPromise.catch(() => {});
    try {
      while (true) {
        if (signal.aborted) {
          throw new Error('MCP HTTP response stream timed out or aborted.');
        }
        const next = await Promise.race([reader.read(), abortPromise]);
        if (next.done) break;
        total += next.value.byteLength;
        if (total > maxBytes) {
          throw new Error(`MCP HTTP response exceeded the ${maxBytes} byte safety limit.`);
        }
        const matched = onChunk(next.value);
        if (matched !== undefined) return matched;
      }
      return onEnd();
    } finally {
      signal.removeEventListener('abort', onAbort);
      await close();
    }
  };

  return {
    status: response.status,
    header: name => response.headers.get(name) ?? undefined,
    readText: (maxBytes, signal) => {
      const chunks: Uint8Array[] = [];
      return consume(
        signal,
        maxBytes,
        chunk => {
          chunks.push(chunk);
          return undefined;
        },
        () => Buffer.concat(chunks).toString('utf8'),
      );
    },
    readSse: (expectedId, maxBytes, signal) => {
      const parser = new SseJsonRpcParser(expectedId);
      return consume(signal, maxBytes, chunk => parser.push(chunk), () => parser.finish());
    },
    close,
  };
}

/** Zero-dependency MCP Streamable HTTP JSON-RPC 2.0 transport with pinned-IP SSRF, redirect, size, and timeout guards. */
class McpHttpTransport implements McpRpcTransport {
  private nextId = 1;
  private generation = 0;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;

  constructor(
    private readonly ctx: AppContext,
    private readonly settings: McpBridgeSettings,
    private readonly credentialEnv: string | undefined,
    private readonly fetcher: typeof fetch | undefined = undefined,
    private readonly lookupHost: HostLookup = lookup,
  ) {}

  private readSecret(): string | undefined {
    if (!this.credentialEnv) return undefined;
    const value = this.ctx.credential(this.credentialEnv)?.trim();
    return value || undefined;
  }

  private sendPinnedHttpRequest(
    target: ResolvedMcpEndpoint,
    headers: Record<string, string>,
    body: Buffer,
    signal: AbortSignal,
  ): Promise<HttpRpcResponse> {
    return new Promise<HttpRpcResponse>((resolve, reject) => {
      let settled = false;
      const req = (target.url.protocol === 'https:' ? httpsRequest : httpRequest)(
        target.url,
        {
          method: 'POST',
          headers: {
            ...headers,
            'Accept-Encoding': 'identity',
            'Content-Length': String(body.byteLength),
          },
          signal,
          lookup: (_hostname, lookupOptions, callback) => {
            if (lookupOptions.all) callback(null, [{ address: target.address, family: target.family }]);
            else callback(null, target.address, target.family);
          },
        },
        res => {
          if (settled) {
            res.destroy();
            return;
          }
          settled = true;
          resolve(wrapIncomingMessage(req, res));
        },
      );
      req.on('error', err => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      req.end(body);
    });
  }

  private async postJsonRpc(
    payload: JsonRpcRequest | JsonRpcNotification,
    signal: AbortSignal,
    expectResponse: boolean,
  ): Promise<unknown> {
    const timeoutSignal = AbortSignal.any([
      AbortSignal.timeout(this.settings.timeoutMs),
      signal,
      this.ctx.signal,
    ]);
    const target = await resolveSafeMcpEndpoint(
      this.settings.endpoint,
      this.settings.allowLocalEndpoint,
      timeoutSignal,
      this.lookupHost,
    );
    if (timeoutSignal.aborted) {
      throw new ActionNotDispatchedError('MCP HTTP request aborted before dispatch.');
    }

    const secret = this.readSecret();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.protocolVersion ? { 'MCP-Protocol-Version': this.protocolVersion } : {}),
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    };

    const bodyText = JSON.stringify(payload);

    let response: HttpRpcResponse;
    try {
      if (this.fetcher) {
        const fetched = await this.fetcher(target.url.href, {
          method: 'POST',
          redirect: 'manual',
          headers,
          body: bodyText,
          signal: timeoutSignal,
        });
        response = wrapFetchResponse(fetched);
      } else {
        response = await this.sendPinnedHttpRequest(target, headers, Buffer.from(bodyText, 'utf8'), timeoutSignal);
      }
    } catch (error) {
      const msg = scrubSecret(errorText(error), secret);
      throw new Error(`MCP HTTP request failed after dispatch: ${msg}`);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.close();
      throw new Error(`MCP HTTP endpoint redirected (HTTP ${response.status}); redirects are disabled for SSRF and credential safety.`);
    }

    const returnedSession = response.header('mcp-session-id')?.trim();
    if (returnedSession) {
      this.sessionId = returnedSession;
    }

    if (response.status < 200 || response.status >= 300) {
      const mayBeDefiniteHttpFailure = DEFINITE_HTTP_FAILURE_STATUSES.has(response.status);
      const readLimit = mayBeDefiniteHttpFailure && expectResponse ? MAX_RESPONSE_BYTES : 32_768;
      let rawError = '';
      let bodyReadFailed = false;
      try {
        rawError = await response.readText(readLimit, timeoutSignal);
      } catch {
        bodyReadFailed = true;
      }
      if (response.status === 404 && this.sessionId) {
        this.resetSession();
      }
      const trimmedError = rawError.trim();
      const errorContentType = (response.header('content-type') ?? '').toLowerCase();
      const looksLikeJson = trimmedError.startsWith('{') || trimmedError.startsWith('[') || errorContentType.includes('json');
      let parsedError: unknown;
      let hasParsedError = false;
      let malformedJsonError = false;
      if (!bodyReadFailed && looksLikeJson && trimmedError.length > 0) {
        try {
          parsedError = JSON.parse(trimmedError);
          hasParsedError = true;
        } catch {
          malformedJsonError = true;
        }
      }
      if (
        mayBeDefiniteHttpFailure
        && expectResponse
        && hasParsedError
        && isPlainObject(parsedError)
        && ('jsonrpc' in parsedError || ('id' in parsedError && ('result' in parsedError || 'error' in parsedError)))
      ) {
        // Inspect JSON-RPC evidence before letting HTTP 400 classify -32603 or contradictory payloads as failed (ADR-0008).
        unwrapJsonRpcResponse(parsedError as JsonRpcResponse, (payload as JsonRpcRequest).id, secret);
        throw new Error(`MCP server returned HTTP ${response.status} with a JSON-RPC result body.`);
      }
      let cleanError: string;
      if (bodyReadFailed) {
        cleanError = 'response body could not be read completely';
      } else if (hasParsedError) {
        // Scrub parsed JSON recursively so double-escaped secrets inside nested JSON error messages (e.g. HTTP 500) cannot survive.
        const diagnostic = redactDiagnosticValue(parsedError);
        cleanError = scrubSecret(JSON.stringify(scrubSecretValueLossless(diagnostic, secret)) ?? '', secret, 300);
      } else if (malformedJsonError && secretNeedles(secret).length > 0) {
        cleanError = 'malformed JSON error body';
      } else {
        cleanError = scrubSecret(redactDiagnosticText(trimmedError), secret, 300);
      }
      const hint = (response.status === 401 || response.status === 403) && this.credentialEnv
        ? ` (check credential ${this.credentialEnv})`
        : '';
      const message = `MCP HTTP error ${response.status}${cleanError ? `: ${cleanError}` : ''}${hint}`;
      // Never classify a 4xx as definite failed when its body could not be read completely or contained truncated JSON (ADR-0008).
      if (mayBeDefiniteHttpFailure && !(expectResponse && (bodyReadFailed || malformedJsonError))) {
        throw new NativeApiError({ httpStatus: response.status, message }, message, 'failed');
      }
      throw new Error(message);
    }

    if (!expectResponse) {
      await response.close();
      return undefined;
    }
    if (response.status === 202 || response.status === 204) {
      await response.close();
      throw new Error(`MCP server returned HTTP ${response.status} without a JSON-RPC response body.`);
    }

    const contentType = (response.header('content-type') ?? '').toLowerCase();
    const requestId = (payload as JsonRpcRequest).id;

    let rpcResponse: JsonRpcResponse;
    if (contentType.includes('text/event-stream')) {
      try {
        rpcResponse = await response.readSse(requestId, MAX_RESPONSE_BYTES, timeoutSignal);
      } catch (error) {
        throw new Error(scrubSecret(errorText(error), secret));
      }
    } else {
      let responseBody: string;
      try {
        responseBody = await response.readText(MAX_RESPONSE_BYTES, timeoutSignal);
      } catch (error) {
        throw new Error(scrubSecret(errorText(error), secret));
      }
      try {
        rpcResponse = JSON.parse(responseBody) as JsonRpcResponse;
      } catch (error) {
        throw new Error(`MCP HTTP endpoint returned invalid JSON: ${scrubSecret(errorText(error), secret)}`);
      }
    }

    const result = unwrapJsonRpcResponse(rpcResponse, requestId, secret);
    if (payload.method === 'initialize' && isPlainObject(result) && typeof result.protocolVersion === 'string') {
      this.protocolVersion = result.protocolVersion;
    }
    return result;
  }

  async request(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return this.postJsonRpc(payload, signal, true);
  }

  async notify(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal): Promise<void> {
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await this.postJsonRpc(payload, signal, false);
  }

  isSessionActive(): boolean {
    return true;
  }

  sessionGeneration(): number {
    return this.generation;
  }

  resetSession(): void {
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.generation++;
  }

  async dispose(): Promise<void> {
    this.resetSession();
  }
}

interface PendingStdioRequest {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

/** Zero-dependency MCP stdio subprocess JSON-RPC 2.0 transport (`shell: false`, newline-delimited JSON, clean disposal). */
class McpStdioTransport implements McpRpcTransport {
  private nextId = 1;
  private generation = 0;
  private child: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<ChildProcessWithoutNullStreams> | undefined;
  private pending = new Map<number, PendingStdioRequest>();
  private stdoutBuffer = '';
  private stdoutBufferBytes = 0;
  private droppingOversizedStdoutLine = false;
  private stderrTail = '';
  private disposed = false;

  constructor(
    private readonly ctx: AppContext,
    private readonly settings: McpBridgeSettings,
    private readonly credentialEnv: string | undefined,
  ) {}

  private readSecret(): string | undefined {
    if (!this.credentialEnv) return undefined;
    const value = this.ctx.credential(this.credentialEnv)?.trim();
    return value || undefined;
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of SAFE_STDIO_ENV_KEYS) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    if (process.platform === 'win32') {
      for (const key of WINDOWS_STDIO_ENV_KEYS) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
      }
    }
    // ADR-0020: never export credential-store values to the child environment unless explicitly opted in.
    if (this.settings.passCredentialEnvToStdio && this.credentialEnv) {
      const secret = this.readSecret();
      if (secret) env[this.credentialEnv] = secret;
    }
    return env;
  }

  private async ensureProcess(signal: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
    if (this.disposed || this.ctx.signal.aborted || signal.aborted) {
      throw new ActionNotDispatchedError('MCP stdio transport is closed or aborted before dispatch.');
    }
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed) {
      return this.child;
    }
    if (this.starting) {
      return this.starting;
    }

    validateStdioCommandConfig(this.settings.command, this.settings.args);

    this.starting = new Promise<ChildProcessWithoutNullStreams>((resolveStart, rejectStart) => {
      let settled = false;
      const finishResolve = (proc: ChildProcessWithoutNullStreams) => {
        if (settled) return;
        settled = true;
        this.starting = undefined;
        resolveStart(proc);
      };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        this.starting = undefined;
        rejectStart(err);
      };

      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn(this.settings.command, this.settings.args, {
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: this.buildChildEnv(),
        });
      } catch (error) {
        finishReject(new ActionNotDispatchedError(`Failed to spawn MCP stdio server: ${errorText(error)}`));
        return;
      }

      this.stdoutBuffer = '';
      this.stdoutBufferBytes = 0;
      this.droppingOversizedStdoutLine = false;
      this.stderrTail = '';

      proc.stdin.on('error', () => {
        // Handled via exit/close and pending request rejection.
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        const combined = this.stderrTail + chunk;
        const scrubbed = scrubSecret(combined, this.readSecret(), combined.length + 1024);
        this.stderrTail = scrubbed.slice(-MAX_STDERR_CHARS);
      });

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        this.handleStdoutChunk(proc, chunk);
      });

      proc.once('spawn', () => {
        this.child = proc;
        this.generation++;
        finishResolve(proc);
      });

      proc.once('error', error => {
        if (this.child === proc) {
          this.child = undefined;
          this.generation++;
        }
        const msg = scrubSecret(errorText(error), this.readSecret());
        if (!settled) {
          finishReject(new ActionNotDispatchedError(`Failed to start MCP stdio command "${this.settings.command}": ${msg}`));
          return;
        }
        this.rejectAllPending(new Error(`MCP stdio process error: ${msg}`));
      });

      proc.once('close', (code, termSignal) => {
        if (this.child === proc) {
          this.child = undefined;
          this.generation++;
        }
        const stderrNote = this.stderrTail.trim()
          ? `; stderr: ${scrubSecret(this.stderrTail.trim(), this.readSecret(), 240)}`
          : '';
        const reason = `MCP stdio process exited (code=${String(code)}, signal=${String(termSignal)})${stderrNote}`;
        if (!settled) {
          finishReject(new ActionNotDispatchedError(reason));
          return;
        }
        this.rejectAllPending(new Error(reason));
      });
    });

    return this.starting;
  }

  private handleStdoutChunk(proc: ChildProcessWithoutNullStreams, chunk: string): void {
    let cursor = 0;
    while (cursor < chunk.length) {
      const newlineIndex = chunk.indexOf('\n', cursor);
      if (newlineIndex === -1) {
        if (this.droppingOversizedStdoutLine) return;
        const rest = chunk.slice(cursor);
        const restBytes = Buffer.byteLength(rest, 'utf8');
        if (this.stdoutBufferBytes + restBytes > MAX_RESPONSE_BYTES) {
          this.stdoutBuffer = '';
          this.stdoutBufferBytes = 0;
          this.droppingOversizedStdoutLine = true;
          this.ctx.log('warn', 'MCP stdio stdout line exceeded safety buffer limit and was dropped.');
          return;
        }
        this.stdoutBuffer += rest;
        this.stdoutBufferBytes += restBytes;
        return;
      }

      const segment = chunk.slice(cursor, newlineIndex);
      cursor = newlineIndex + 1;

      if (this.droppingOversizedStdoutLine) {
        this.droppingOversizedStdoutLine = false;
        continue;
      }

      const segmentBytes = Buffer.byteLength(segment, 'utf8');
      if (this.stdoutBufferBytes + segmentBytes > MAX_RESPONSE_BYTES) {
        this.stdoutBuffer = '';
        this.stdoutBufferBytes = 0;
        this.ctx.log('warn', 'MCP stdio stdout line exceeded safety buffer limit and was dropped.');
        continue;
      }

      const combined = this.stdoutBuffer ? this.stdoutBuffer + segment : segment;
      this.stdoutBuffer = '';
      this.stdoutBufferBytes = 0;
      const rawLine = combined.replace(/\r$/, '').trim();
      if (rawLine) {
        this.handleLine(proc, rawLine);
      }
    }
  }

  private handleLine(proc: ChildProcessWithoutNullStreams, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.ctx.log('warn', `Ignored non-JSON stdout line from MCP stdio server: ${scrubSecret(line, this.readSecret(), 160)}`);
      return;
    }
    if (!isPlainObject(parsed)) return;

    // Respond minimally to server-to-client requests (e.g. ping) so servers never block.
    if (typeof parsed.method === 'string' && parsed.id !== undefined && parsed.id !== null) {
      const reply = parsed.method === 'ping'
        ? { jsonrpc: '2.0', id: parsed.id, result: {} }
        : { jsonrpc: '2.0', id: parsed.id, error: { code: -32601, message: `Unsupported client method: ${parsed.method}` } };
      try {
        if (!proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write(`${JSON.stringify(reply)}\n`);
        }
      } catch {
        // Ignore write error during shutdown.
      }
      return;
    }

    if (typeof parsed.id !== 'number') return;
    const entry = this.pending.get(parsed.id);
    if (!entry) return;
    this.pending.delete(parsed.id);
    entry.cleanup();
    try {
      const result = unwrapJsonRpcResponse(parsed as JsonRpcResponse, parsed.id, this.readSecret());
      entry.resolve(result);
    } catch (error) {
      entry.reject(error);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(error);
    }
  }

  async request(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal): Promise<unknown> {
    const proc = await this.ensureProcess(signal);
    if (this.disposed || this.ctx.signal.aborted || signal.aborted) {
      throw new ActionNotDispatchedError('MCP stdio request aborted before dispatch.');
    }
    if (proc.stdin.destroyed || !proc.stdin.writable || proc.exitCode !== null || proc.signalCode !== null) {
      throw new ActionNotDispatchedError('MCP stdio server stdin is not writable before dispatch.');
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const serialized = `${JSON.stringify(payload)}\n`;

    return new Promise<unknown>((resolveReq, rejectReq) => {
      const onAbort = () => {
        const current = this.pending.get(id);
        if (!current) return;
        this.pending.delete(id);
        current.cleanup();
        rejectReq(new Error(`MCP stdio request "${method}" aborted after dispatch.`));
      };
      const timer = setTimeout(() => {
        const current = this.pending.get(id);
        if (!current) return;
        this.pending.delete(id);
        current.cleanup();
        rejectReq(new Error(`MCP stdio request "${method}" timed out after ${this.settings.timeoutMs}ms.`));
      }, this.settings.timeoutMs);
      timer.unref?.();

      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.ctx.signal.removeEventListener('abort', onAbort);
      };

      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, cleanup });
      signal.addEventListener('abort', onAbort, { once: true });
      this.ctx.signal.addEventListener('abort', onAbort, { once: true });

      try {
        proc.stdin.write(serialized, writeErr => {
          if (!writeErr) return;
          const current = this.pending.get(id);
          if (!current) return;
          this.pending.delete(id);
          current.cleanup();
          rejectReq(new Error(`MCP stdio write failed: ${scrubSecret(errorText(writeErr), this.readSecret())}`));
        });
      } catch (error) {
        const current = this.pending.get(id);
        if (current) {
          this.pending.delete(id);
          current.cleanup();
        }
        rejectReq(new Error(`MCP stdio write failed: ${scrubSecret(errorText(error), this.readSecret())}`));
      }
    });
  }

  async notify(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal): Promise<void> {
    const proc = await this.ensureProcess(signal);
    if (this.disposed || this.ctx.signal.aborted || signal.aborted) return;
    if (proc.stdin.destroyed || !proc.stdin.writable) return;
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    await new Promise<void>((resolveWrite, rejectWrite) => {
      proc.stdin.write(`${JSON.stringify(payload)}\n`, err => (err ? rejectWrite(err) : resolveWrite()));
    });
  }

  isSessionActive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed);
  }

  sessionGeneration(): number {
    return this.generation;
  }

  resetSession(): void {
    this.generation++;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation++;
    const proc = this.child ?? (await this.starting?.catch(() => undefined));
    this.child = undefined;
    this.starting = undefined;
    this.rejectAllPending(new Error('MCP stdio transport disposed.'));
    if (!proc) return;

    try {
      proc.stdin.end();
    } catch {
      // Ignore stdin close errors.
    }

    if (proc.exitCode !== null || proc.signalCode !== null) return;

    const waitExit = (ms: number) =>
      new Promise<boolean>(resolveWait => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolveWait(true);
          return;
        }
        const onExit = () => {
          clearTimeout(timer);
          resolveWait(true);
        };
        const timer = setTimeout(() => {
          proc.removeListener('exit', onExit);
          proc.removeListener('close', onExit);
          resolveWait(false);
        }, ms);
        timer.unref?.();
        proc.once('exit', onExit);
        proc.once('close', onExit);
      });

    try {
      proc.kill('SIGTERM');
    } catch {
      return;
    }
    const exitedCleanly = await waitExit(STDIO_DISPOSE_GRACE_MS);
    if (!exitedCleanly && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        return;
      }
      await waitExit(STDIO_KILL_WAIT_MS);
    }
  }
}

/** High-level MCP JSON-RPC 2.0 session client (initialize + tools + resources). */
export class McpClient {
  private initialized = false;
  private initializedGeneration: number | undefined;
  private initPromise: Promise<void> | undefined;
  private serverInfo: { name?: string; version?: string } = {};

  constructor(
    private readonly transport: McpRpcTransport,
    private readonly readSecret: () => string | undefined = () => undefined,
  ) {}

  getServerInfo(): { name?: string; version?: string } {
    return { ...this.serverInfo };
  }

  async ensureInitialized(signal: AbortSignal): Promise<void> {
    if (
      this.initialized
      && this.transport.isSessionActive()
      && this.initializedGeneration === this.transport.sessionGeneration()
    ) {
      return;
    }
    this.initialized = false;
    this.initializedGeneration = undefined;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const result = await this.transport.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: 'qiuyue-mcp-bridge',
            version: manifest.version ?? '1.0.0',
          },
        },
        signal,
      );
      const activeGeneration = this.transport.sessionGeneration();
      if (isPlainObject(result) && isPlainObject(result.serverInfo)) {
        const secret = this.readSecret();
        this.serverInfo = {
          ...(typeof result.serverInfo.name === 'string' ? { name: scrubSecret(result.serverInfo.name, secret, 512) } : {}),
          ...(typeof result.serverInfo.version === 'string' ? { version: scrubSecret(result.serverInfo.version, secret, 256) } : {}),
        };
      }
      try {
        await this.transport.notify('notifications/initialized', undefined, signal);
      } catch {
        // Some minimal MCP servers do not implement notifications/initialized; handshake already completed.
      }
      if (this.transport.isSessionActive() && this.transport.sessionGeneration() === activeGeneration) {
        this.initialized = true;
        this.initializedGeneration = activeGeneration;
      } else {
        this.initialized = false;
        this.initializedGeneration = undefined;
      }
    })().finally(() => {
      this.initPromise = undefined;
    });

    return this.initPromise;
  }

  private handleTransportError(error: unknown): never {
    if (
      !this.transport.isSessionActive()
      || (isNativeApiError(error) && isPlainObject(error.response) && error.response.httpStatus === 404)
    ) {
      this.initialized = false;
      this.initializedGeneration = undefined;
    }
    throw error;
  }

  async listTools(signal: AbortSignal): Promise<CachedMcpTool[]> {
    await this.ensureInitialized(signal);
    const collected: CachedMcpTool[] = [];
    const seenNames = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      let result: unknown;
      try {
        result = await this.transport.request(
          'tools/list',
          cursor !== undefined ? { cursor } : {},
          signal,
        );
      } catch (error) {
        this.handleTransportError(error);
      }
      if (!isPlainObject(result) || !Array.isArray(result.tools)) {
        throw new Error('MCP server returned an invalid tools/list result.');
      }
      const secret = this.readSecret();
      for (const raw of result.tools) {
        if (!isPlainObject(raw) || typeof raw.name !== 'string' || !raw.name.trim()) continue;
        const name = scrubSecret(raw.name.trim(), secret, 512);
        if (!name || seenNames.has(name)) continue;
        seenNames.add(name);
        const annotations = isPlainObject(raw.annotations) ? raw.annotations : undefined;
        const inputSchema = isPlainObject(raw.inputSchema)
          ? (scrubSecretValue(raw.inputSchema, secret) as Record<string, unknown>)
          : { type: 'object', properties: {} };
        collected.push({
          name,
          description: typeof raw.description === 'string' ? scrubSecret(raw.description, secret, 4_000) : '',
          readOnlyHint: annotations?.readOnlyHint === true,
          inputSchema,
        });
        if (collected.length >= MAX_CACHED_TOOLS) return collected;
      }
      const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor.trim() ? result.nextCursor : undefined;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    return collected;
  }

  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    try {
      await this.ensureInitialized(signal);
    } catch (error) {
      // Handshake failed before tools/call was ever sent -> definite pre-dispatch failure (ADR-0008).
      if (isActionNotDispatched(error)) rethrowScrubbedError(error, this.readSecret());
      const secret = this.readSecret();
      throw new ActionNotDispatchedError(
        `MCP initialize failed before calling "${scrubSecret(name, secret, 512)}": ${scrubSecret(errorText(error), secret)}`,
      );
    }
    try {
      return await this.transport.request('tools/call', { name, arguments: args }, signal);
    } catch (error) {
      this.handleTransportError(error);
    }
  }

  async listResources(cursor: string | undefined, signal: AbortSignal): Promise<{ resources: unknown[]; nextCursor: string | null }> {
    await this.ensureInitialized(signal);
    let result: unknown;
    try {
      result = await this.transport.request(
        'resources/list',
        cursor !== undefined ? { cursor } : {},
        signal,
      );
    } catch (error) {
      this.handleTransportError(error);
    }
    if (!isPlainObject(result) || !Array.isArray(result.resources)) {
      throw new Error('MCP server returned an invalid resources/list result.');
    }
    const secret = this.readSecret();
    const resources = result.resources
      .filter(isPlainObject)
      .map(item => ({
        uri: typeof item.uri === 'string' ? scrubSecret(item.uri, secret, 4_096) : '',
        name: typeof item.name === 'string' ? scrubSecret(item.name, secret, 512) : '',
        ...(typeof item.title === 'string' ? { title: scrubSecret(item.title, secret, 512) } : {}),
        ...(typeof item.description === 'string' ? { description: scrubSecret(item.description, secret, 4_000) } : {}),
        ...(typeof item.mimeType === 'string' ? { mimeType: scrubSecret(item.mimeType, secret, 512) } : {}),
        ...(typeof item.size === 'number' && Number.isFinite(item.size) ? { size: item.size } : {}),
      }))
      .filter(item => item.uri);
    const nextCursor = typeof result.nextCursor === 'string' && result.nextCursor.trim() ? result.nextCursor : null;
    if (nextCursor && containsSecret(nextCursor, secret)) {
      throw new Error('MCP server returned a nextCursor containing a configured credential; refusing to expose it.');
    }
    return { resources, nextCursor };
  }

  async readResource(uri: string, signal: AbortSignal): Promise<unknown> {
    await this.ensureInitialized(signal);
    try {
      return await this.transport.request('resources/read', { uri }, signal);
    } catch (error) {
      this.handleTransportError(error);
    }
  }

  async dispose(): Promise<void> {
    this.initialized = false;
    this.initializedGeneration = undefined;
    this.initPromise = undefined;
    await this.transport.dispose();
  }
}

function sanitizeContentBlocks(rawContent: unknown, secret: string | undefined, maxTextChars: number): {
  blocks: unknown[];
  textParts: string[];
  totalChars: number;
  truncated: boolean;
} {
  const items = Array.isArray(rawContent) ? rawContent : [];
  const blocks: unknown[] = [];
  const textParts: string[] = [];
  let remaining = maxTextChars;
  let totalChars = 0;
  let truncated = false;

  const takeText = (rawText: string): string => {
    const cleaned = scrubSecret(rawText, secret, MAX_STORED_TEXT_CHARS);
    totalChars += cleaned.length;
    if (remaining <= 0) {
      truncated = true;
      return '';
    }
    if (cleaned.length <= remaining) {
      remaining -= cleaned.length;
      return cleaned;
    }
    const slice = cleaned.slice(0, remaining);
    remaining = 0;
    truncated = true;
    return slice;
  };

  for (const item of items) {
    if (!isPlainObject(item)) {
      const asText = takeText(String(item));
      if (asText) {
        textParts.push(asText);
        blocks.push({ type: 'text', text: asText });
      }
      continue;
    }

    const type = typeof item.type === 'string' ? item.type : 'unknown';
    if (type === 'text' && typeof item.text === 'string') {
      const part = takeText(item.text);
      if (part) {
        textParts.push(part);
        blocks.push({ type: 'text', text: part });
      }
      continue;
    }
    if (type === 'image' || type === 'audio') {
      const dataLen = typeof item.data === 'string' ? Math.floor((item.data.length * 3) / 4) : 0;
      blocks.push({
        type,
        mimeType: typeof item.mimeType === 'string' ? scrubSecret(item.mimeType, secret, 512) : 'application/octet-stream',
        bytes: dataLen,
        omitted: true,
      });
      continue;
    }
    if (type === 'resource' && isPlainObject(item.resource)) {
      const res = item.resource;
      const resUri = typeof res.uri === 'string' ? scrubSecret(res.uri, secret, 4_096) : '';
      const resMimeType = typeof res.mimeType === 'string' ? scrubSecret(res.mimeType, secret, 512) : undefined;
      if (typeof res.text === 'string') {
        const part = takeText(res.text);
        if (part) textParts.push(part);
        blocks.push({
          type: 'resource',
          uri: resUri,
          ...(resMimeType !== undefined ? { mimeType: resMimeType } : {}),
          text: part,
        });
      } else {
        const blobBytes = typeof res.blob === 'string' ? Math.floor((res.blob.length * 3) / 4) : 0;
        blocks.push({
          type: 'resource',
          uri: resUri,
          ...(resMimeType !== undefined ? { mimeType: resMimeType } : {}),
          blobBytes,
          omitted: true,
        });
      }
      continue;
    }

    const fallbackText = takeText(JSON.stringify(scrubSecretValueLossless(item, secret)));
    if (fallbackText) {
      textParts.push(fallbackText);
      blocks.push({ type: scrubSecret(type, secret, 200), summary: fallbackText });
    }
  }

  return { blocks, textParts, totalChars, truncated };
}

function formatMcpCallResult(
  rawResult: unknown,
  secret: string | undefined,
  maxTextChars: number,
  sourceIdForNote?: string,
): FormattedMcpContent {
  const valid = assertValidMcpCallResult(rawResult);

  const isError = valid.isError === true;
  // Tool-level failures can quote upstream HTTP diagnostics just like JSON-RPC
  // errors. Clean the complete result before either storage or preview limits.
  const content = isError ? redactDiagnosticValue(valid.content) : valid.content;
  const sanitized = sanitizeContentBlocks(content, secret, maxTextChars);
  let text = sanitized.textParts.join('\n');
  let totalChars = sanitized.totalChars;
  let truncated = sanitized.truncated;

  let structuredContent: unknown;
  if (valid.structuredContent !== undefined) {
    // Losslessly scrub raw object keys and strings before JSON.stringify so escaped secrets cannot survive
    // and legitimate fields longer than scrubSecretValue's 2,000-char cache cap are not silently truncated.
    const structured = isError ? redactDiagnosticValue(valid.structuredContent) : valid.structuredContent;
    const scrubbedStructured = scrubSecretValueLossless(structured, secret);
    const rawSerialized = JSON.stringify(scrubbedStructured);
    if (rawSerialized !== undefined) {
      const cleaned = scrubSecretText(rawSerialized, secret);
      const exceedsStoredCap = cleaned.length > MAX_STORED_TEXT_CHARS;
      const serialized = exceedsStoredCap ? `${cleaned.slice(0, MAX_STORED_TEXT_CHARS)}…` : cleaned;
      if (exceedsStoredCap) {
        truncated = true;
      }
      if (!text) {
        totalChars = cleaned.length;
        if (serialized.length > maxTextChars) {
          text = serialized.slice(0, maxTextChars);
          truncated = true;
        } else {
          text = serialized;
        }
      }
      if (!exceedsStoredCap && cleaned.length <= maxTextChars) {
        try {
          structuredContent = JSON.parse(cleaned);
        } catch {
          structuredContent = cleaned;
        }
      } else {
        truncated = true;
      }
    }
  }

  return {
    isError,
    text,
    content: sanitized.blocks,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    truncated,
    totalChars,
    ...(truncated && sourceIdForNote
      ? { note: `Output truncated to ${maxTextChars} characters (total ${totalChars}). Use read_event with id "${sourceIdForNote}" and offset to read more.` }
      : {}),
  };
}

function formatMcpResourceResult(
  uri: string,
  rawResult: unknown,
  secret: string | undefined,
  maxTextChars: number,
  sourceIdForNote?: string,
): {
  uri: string;
  contents: unknown[];
  text: string;
  truncated: boolean;
  totalChars: number;
  note?: string;
} {
  const scrubbedUri = scrubSecret(uri, secret, 4_096);
  const rawContents = isPlainObject(rawResult) && Array.isArray(rawResult.contents) ? rawResult.contents : [];
  const contents: unknown[] = [];
  const textParts: string[] = [];
  let remaining = maxTextChars;
  let totalChars = 0;
  let truncated = false;

  for (const entry of rawContents) {
    if (!isPlainObject(entry)) continue;
    const itemUri = typeof entry.uri === 'string' && entry.uri ? scrubSecret(entry.uri, secret, 4_096) : scrubbedUri;
    const mimeType = typeof entry.mimeType === 'string' ? scrubSecret(entry.mimeType, secret, 512) : undefined;
    if (typeof entry.text === 'string') {
      const cleaned = scrubSecret(entry.text, secret, MAX_STORED_TEXT_CHARS);
      totalChars += cleaned.length;
      let chunk = '';
      if (remaining <= 0) {
        truncated = true;
      } else if (cleaned.length <= remaining) {
        chunk = cleaned;
        remaining -= cleaned.length;
      } else {
        chunk = cleaned.slice(0, remaining);
        remaining = 0;
        truncated = true;
      }
      if (chunk) textParts.push(chunk);
      contents.push({
        uri: itemUri,
        ...(mimeType ? { mimeType } : {}),
        text: chunk,
      });
    } else {
      const blobBytes = typeof entry.blob === 'string' ? Math.floor((entry.blob.length * 3) / 4) : 0;
      contents.push({
        uri: itemUri,
        ...(mimeType ? { mimeType } : {}),
        blobBytes,
        omitted: true,
      });
    }
  }

  return {
    uri: scrubbedUri,
    contents,
    text: textParts.join('\n'),
    truncated,
    totalChars,
    ...(truncated && sourceIdForNote
      ? { note: `Resource text truncated to ${maxTextChars} characters (total ${totalChars}). Use read_event with id "${sourceIdForNote}" and offset to read more.` }
      : {}),
  };
}

/** Governed MCP Bridge service coordinating transport, policy, kernel quota, provenance, and WebUI view state. */
export class McpBridgeService {
  readonly settings: McpBridgeSettings;
  readonly credentialEnv: string | undefined;
  private readonly allowSet: ReadonlySet<string>;
  private readonly denySet: ReadonlySet<string>;
  private readonly readOnlySet: ReadonlySet<string>;
  private readonly quota: AppQuota | undefined;
  private readonly lookupHost: HostLookup | undefined;
  private readonly client: McpClient;

  constructor(
    private readonly ctx: AppContext,
    rawSettings: Readonly<Record<string, unknown>> | McpBridgeSettings = ctx.settings,
    options: McpBridgeServiceOptions = {},
  ) {
    this.settings = normalizeSettings(rawSettings as Readonly<Record<string, unknown>>);
    this.credentialEnv = resolveMcpCredentialEnv(ctx, this.settings.apiKeyEnv);
    this.allowSet = new Set(this.settings.allowTools);
    this.denySet = new Set(this.settings.denyTools);
    this.readOnlySet = new Set(this.settings.readOnlyTools);
    this.lookupHost = options.lookupHost;
    this.quota = typeof ctx.quota === 'function'
      ? ctx.quota('mcp_requests', { limit: this.settings.requestsPerDay, windowMs: DAY_WINDOW_MS })
      : undefined;

    const transport: McpRpcTransport = this.settings.transport === 'stdio'
      ? new McpStdioTransport(ctx, this.settings, this.credentialEnv)
      : new McpHttpTransport(ctx, this.settings, this.credentialEnv, options.fetcher, options.lookupHost);
    this.client = new McpClient(transport, () => this.readSecret());
  }

  private readSecret(): string | undefined {
    if (!this.credentialEnv) return undefined;
    const value = this.ctx.credential(this.credentialEnv)?.trim();
    return value || undefined;
  }

  /** Check whether a remote MCP tool name is allowed by operator `denyTools` (wins) and `allowTools`. */
  isRemoteToolAllowed(name: string): boolean {
    if (!name || this.denySet.has(name)) return false;
    if (this.allowSet.size > 0 && !this.allowSet.has(name)) return false;
    return true;
  }

  /** Throw `ActionNotDispatchedError` when a remote MCP tool name is denied or outside the allowlist. */
  assertRemoteToolAllowed(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new ActionNotDispatchedError('Remote MCP tool name must not be empty.');
    }
    if (this.denySet.has(trimmed)) {
      throw new ActionNotDispatchedError(`Remote MCP tool "${trimmed}" is refused by operator denyTools policy.`);
    }
    if (this.allowSet.size > 0 && !this.allowSet.has(trimmed)) {
      throw new ActionNotDispatchedError(`Remote MCP tool "${trimmed}" is not permitted by operator allowTools policy.`);
    }
  }

  private assertNoSecretInArgs(secret: string | undefined, ...values: unknown[]): void {
    const needle = normalizedSecret(secret);
    if (!needle) return;
    for (const value of values) {
      if (value === undefined) continue;
      if (containsSecretValue(value, needle)) {
        throw new ActionNotDispatchedError(
          'Refusing to dispatch MCP request whose arguments contain a configured credential.',
        );
      }
      try {
        const serialized = JSON.stringify(value);
        if (typeof serialized === 'string' && serialized.includes(needle)) {
          throw new ActionNotDispatchedError(
            'Refusing to dispatch MCP request whose arguments contain a configured credential.',
          );
        }
      } catch (error) {
        if (isActionNotDispatched(error)) throw error;
      }
    }
  }

  private scrubCachedTool(tool: CachedMcpTool, secret: string | undefined): CachedMcpTool {
    return {
      name: typeof tool.name === 'string' ? scrubSecret(tool.name, secret, 512) : '',
      description: typeof tool.description === 'string' ? scrubSecret(tool.description, secret, 4_000) : '',
      readOnlyHint: tool.readOnlyHint === true,
      inputSchema: isPlainObject(tool.inputSchema)
        ? (scrubSecretValue(tool.inputSchema, secret) as Record<string, unknown>)
        : { type: 'object', properties: {} },
    };
  }

  private getCachedToolsState(): CachedMcpToolsState | undefined {
    const raw = this.ctx.storage.get<CachedMcpToolsState>('cached_tools');
    if (!raw || !Array.isArray(raw.tools)) return undefined;
    const secret = this.readSecret();
    if (!normalizedSecret(secret) || !containsSecretValue(raw, secret)) return raw;
    const scrubbed: CachedMcpToolsState = {
      updatedAt: raw.updatedAt,
      ...(typeof raw.serverName === 'string' && raw.serverName
        ? { serverName: scrubSecret(raw.serverName, secret, 512) }
        : {}),
      ...(typeof raw.serverVersion === 'string' && raw.serverVersion
        ? { serverVersion: scrubSecret(raw.serverVersion, secret, 256) }
        : {}),
      tools: raw.tools
        .filter(isPlainObject)
        .map(tool => this.scrubCachedTool(tool as unknown as CachedMcpTool, secret)),
    };
    if (JSON.stringify(scrubbed) !== JSON.stringify(raw) && !this.ctx.signal.aborted) {
      try {
        this.ctx.storage.set('cached_tools', scrubbed);
      } catch {
        // Ignore best-effort write-back failure when storage is read-only or instance is stopping.
      }
    }
    return scrubbed;
  }

  private saveCachedTools(tools: CachedMcpTool[]): CachedMcpToolsState {
    const secret = this.readSecret();
    const info = this.client.getServerInfo();
    const scrubbedTools: CachedMcpTool[] = tools
      .slice(0, MAX_CACHED_TOOLS)
      .map(tool => this.scrubCachedTool(tool, secret));
    const state: CachedMcpToolsState = {
      updatedAt: Date.now(),
      ...(info.name ? { serverName: scrubSecret(info.name, secret, 512) } : {}),
      ...(info.version ? { serverVersion: scrubSecret(info.version, secret, 256) } : {}),
      tools: scrubbedTools,
    };
    this.ctx.storage.set('cached_tools', state);
    return state;
  }

  private getRecentCalls(): RecentMcpCall[] {
    const raw = this.ctx.storage.get<RecentMcpCall[]>('recent_calls', []);
    if (!Array.isArray(raw)) return [];
    const secret = this.readSecret();
    if (!normalizedSecret(secret) || !containsSecretValue(raw, secret)) return raw;
    const scrubbed = raw.map(entry => {
      if (!isPlainObject(entry)) return entry;
      const item = entry as RecentMcpCall;
      return {
        ...item,
        tool: typeof item.tool === 'string' ? scrubSecret(item.tool, secret, 512) : '',
        ...(typeof item.preview === 'string' ? { preview: scrubSecret(item.preview, secret, 200) } : {}),
        ...(typeof item.error === 'string' ? { error: scrubSecret(item.error, secret, 240) } : {}),
      };
    });
    if (JSON.stringify(scrubbed) !== JSON.stringify(raw) && !this.ctx.signal.aborted) {
      try {
        this.ctx.storage.set('recent_calls', scrubbed);
      } catch {
        // Ignore best-effort write-back failure when storage is read-only or instance is stopping.
      }
    }
    return scrubbed;
  }

  private recordRecentCall(entry: Omit<RecentMcpCall, 'id' | 'at'>): void {
    if (this.ctx.signal.aborted) return;
    try {
      const secret = this.readSecret();
      const next: RecentMcpCall = {
        id: randomUUID(),
        at: Date.now(),
        tool: scrubSecret(entry.tool, secret, 512),
        mode: entry.mode,
        status: entry.status,
        ...(entry.actionId ? { actionId: entry.actionId } : {}),
        ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
        ...(entry.reused !== undefined ? { reused: entry.reused } : {}),
        ...(entry.isError !== undefined ? { isError: entry.isError } : {}),
        ...(entry.preview ? { preview: scrubSecret(entry.preview, secret, 200) } : {}),
        ...(entry.error ? { error: scrubSecret(entry.error, secret, 240) } : {}),
      };
      const existing = this.getRecentCalls();
      this.ctx.storage.set('recent_calls', [next, ...existing].slice(0, MAX_RECENT_CALLS));
    } catch {
      // Do not mask a completed tool outcome if storage is unavailable during shutdown.
    }
  }

  private isCachedToolReadOnly(tool: CachedMcpTool): boolean {
    return this.readOnlySet.has(tool.name) || (this.settings.trustReadOnlyHint && tool.readOnlyHint);
  }

  /** Whether a remote MCP tool is confirmed read-only via operator `readOnlyTools` (or cached `annotations.readOnlyHint === true` only when `trustReadOnlyHint` is enabled). */
  isRemoteToolReadOnly(name: string): boolean {
    if (this.readOnlySet.has(name)) return true;
    if (!this.settings.trustReadOnlyHint) return false;
    const cached = this.getCachedToolsState();
    const found = cached?.tools.find(item => item.name === name);
    return found?.readOnlyHint === true;
  }

  private consumeQuota(): AppQuotaStatus {
    const now = Date.now();
    if (this.quota) {
      const status = this.quota.consume(now);
      if (!status.allowed) {
        const retrySec = Math.max(1, Math.ceil(status.retryAfterMs / 1000));
        throw new ActionNotDispatchedError(
          `MCP request quota (${status.used}/${status.limit} per 24h) exhausted; retry after ${retrySec}s.`,
        );
      }
      return status;
    }

    // Fallback rolling 24h quota if host context does not provide ctx.quota.
    const raw = this.ctx.storage.get<{ timestamps?: number[] }>('quota_fallback:mcp_requests');
    const timestamps = Array.isArray(raw?.timestamps)
      ? raw.timestamps.filter((ts): ts is number => typeof ts === 'number' && ts > now - DAY_WINDOW_MS)
      : [];
    if (timestamps.length >= this.settings.requestsPerDay) {
      const resetAt = timestamps[0]! + DAY_WINDOW_MS;
      const retrySec = Math.max(1, Math.ceil(Math.max(1, resetAt - now) / 1000));
      throw new ActionNotDispatchedError(
        `MCP request quota (${timestamps.length}/${this.settings.requestsPerDay} per 24h) exhausted; retry after ${retrySec}s.`,
      );
    }
    timestamps.push(now);
    this.ctx.storage.set('quota_fallback:mcp_requests', { timestamps });
    return {
      name: 'mcp_requests',
      allowed: true,
      retryAfterMs: 0,
      used: timestamps.length,
      limit: this.settings.requestsPerDay,
      remaining: Math.max(0, this.settings.requestsPerDay - timestamps.length),
      windowMs: DAY_WINDOW_MS,
      resetAt: timestamps[0]! + DAY_WINDOW_MS,
      lastAt: now,
      cooldownUntil: null,
    };
  }

  private async preflightTransport(signal: AbortSignal): Promise<void> {
    if (this.settings.transport === 'http') {
      const timeoutSignal = AbortSignal.any([
        AbortSignal.timeout(this.settings.timeoutMs),
        signal,
        this.ctx.signal,
      ]);
      await assertSafeMcpEndpointUrl(this.settings.endpoint, this.settings.allowLocalEndpoint, timeoutSignal, this.lookupHost);
    } else {
      validateStdioCommandConfig(this.settings.command, this.settings.args);
    }
  }

  /** Discover remote MCP tools (`tools/list`), apply operator allow/deny filters, and refresh cache in `ctx.storage`. */
  async listTools(args: { refresh?: boolean } = {}, call: AppCall) {
    const refresh = args.refresh !== false;
    const secret = this.readSecret();
    const cached = this.getCachedToolsState();
    let state: CachedMcpToolsState;
    let usedCache = false;

    if (!refresh && cached) {
      state = cached;
      usedCache = true;
    } else {
      try {
        await this.preflightTransport(call.signal);
        this.consumeQuota();
        const fetched = await this.client.listTools(call.signal);
        call.signal.throwIfAborted();
        state = this.saveCachedTools(fetched);
      } catch (error) {
        rethrowScrubbedError(error, secret);
      }
    }

    const visible = state.tools
      .filter(tool => this.isRemoteToolAllowed(tool.name))
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        readOnly: this.isCachedToolReadOnly(tool),
        inputSchema: tool.inputSchema,
      }));

    return {
      tools: visible,
      total: visible.length,
      cached: usedCache,
      updatedAt: new Date(state.updatedAt).toISOString(),
    };
  }

  /**
   * Invoke a remote MCP tool:
   * - Denied / non-allowlisted tools fail before dispatch with `ActionNotDispatchedError` -> ledger `failed`.
   * - Confirmed read-only tools execute directly with `call.record('mcp_read', ...)`.
   * - Mutating or unannotated tools execute through `call.action('mcp_call', ...)` under ADR-0008.
   */
  async callTool(args: { name: string; arguments?: Record<string, unknown> }, call: AppCall) {
    const rawName = typeof args.name === 'string' ? args.name.trim() : '';
    const toolArgs: Record<string, unknown> = isPlainObject(args.arguments) ? args.arguments : {};
    const secret = this.readSecret();
    this.assertNoSecretInArgs(secret, args.name, args.arguments);

    // Confirmed read-only path (ONLY when tool is explicitly allowed AND confirmed read-only).
    if (rawName && this.isRemoteToolAllowed(rawName) && this.isRemoteToolReadOnly(rawName)) {
      let rawResult: unknown;
      let fullFormatted: FormattedMcpContent;
      let recorded: { sourceId: string };
      let returned: FormattedMcpContent;
      try {
        await this.preflightTransport(call.signal);
        this.consumeQuota();
        rawResult = await this.client.callTool(rawName, toolArgs, call.signal);
        call.signal.throwIfAborted();

        assertValidMcpCallResult(rawResult);
        fullFormatted = formatMcpCallResult(rawResult, secret, MAX_STORED_TEXT_CHARS);
        recorded = call.record(
          'mcp_read',
          {
            tool: rawName,
            arguments: toolArgs,
            isError: fullFormatted.isError,
            text: fullFormatted.text,
            content: fullFormatted.content,
            ...(fullFormatted.structuredContent !== undefined ? { structuredContent: fullFormatted.structuredContent } : {}),
          },
          { origin: 'external' },
        );
        returned = formatMcpCallResult(rawResult, secret, MAX_RETURN_TEXT_CHARS, recorded.sourceId);
      } catch (error) {
        rethrowScrubbedError(error, secret);
      }

      this.recordRecentCall({
        tool: rawName,
        mode: 'read',
        status: 'success',
        sourceId: recorded.sourceId,
        isError: returned.isError,
        preview: returned.text.slice(0, 160),
      });

      return {
        tool: rawName,
        readOnly: true,
        sourceId: recorded.sourceId,
        isError: returned.isError,
        text: returned.text,
        content: returned.content,
        truncated: returned.truncated,
        totalChars: returned.totalChars,
        ...(returned.note ? { note: returned.note } : {}),
        ...(returned.structuredContent !== undefined ? { structuredContent: returned.structuredContent } : {}),
      };
    }

    // Governed action path for all mutating, unannotated, or policy-refused remote MCP tool calls.
    const { outcome, reused } = await call.action(
      'mcp_call',
      { tool: rawName, arguments: toolArgs },
      async signal => {
        try {
          // Strict pre-dispatch policy, config, SSRF, and quota gates (throw ActionNotDispatchedError -> 'failed').
          this.assertRemoteToolAllowed(rawName);
          if (args.arguments !== undefined && !isPlainObject(args.arguments)) {
            throw new ActionNotDispatchedError('MCP tool arguments must be a JSON object.');
          }
          await this.preflightTransport(signal);
          this.consumeQuota();
          if (signal.aborted) {
            throw new ActionNotDispatchedError('MCP tool call aborted before dispatch.');
          }

          const rawResult = await this.client.callTool(rawName, toolArgs, signal);
          const fullFormatted = formatMcpCallResult(rawResult, secret, MAX_STORED_TEXT_CHARS);
          if (fullFormatted.isError) {
            // A tool may have made partial progress before reporting its error (ADR-0008).
            const message = 'The remote MCP tool returned isError: true. Its side effects are unverified.';
            const details = {
              protocol: 'replied', toolError: true, verification: 'unverified', tool: rawName, ...fullFormatted,
            };
            throw new NativeApiError({ message, details }, message, 'unknown');
          }
          return {
            tool: rawName,
            isError: fullFormatted.isError,
            text: fullFormatted.text,
            content: fullFormatted.content,
            ...(fullFormatted.structuredContent !== undefined ? { structuredContent: fullFormatted.structuredContent } : {}),
            ...(fullFormatted.truncated ? { truncated: true } : {}),
            totalChars: fullFormatted.totalChars,
          };
        } catch (error) {
          rethrowScrubbedError(error, secret);
        }
      },
    );

    if (outcome.status !== 'success') {
      // A dedup hit may predate diagnostic filtering. Clean it before clipping
      // the preview without rewriting the ledger or dispatching the call again.
      const result = reused ? redactDiagnosticValue(outcome.result) : outcome.result;
      const details = isPlainObject(result) && isPlainObject(result.details) ? result.details : undefined;
      const toolError = outcome.status === 'unknown' && details?.toolError === true;
      const errSummary = isPlainObject(result) && typeof result.message === 'string' ? result.message : JSON.stringify(result);
      this.recordRecentCall({
        tool: rawName || '(invalid)',
        mode: 'action',
        status: outcome.status === 'failed' ? 'failed' : 'unknown',
        actionId: outcome.id,
        reused,
        ...(toolError ? { isError: true } : {}),
        error: errSummary,
      });

      // Keep the full bounded receipt in the ledger, including on later reuses.
      const error = toolError && JSON.stringify(details).length > MAX_RETURN_TEXT_CHARS
        ? { message: errSummary, details: {
            protocol: 'replied', toolError: true, verification: 'unverified', tool: rawName,
            text: String(details.text ?? '').slice(0, MAX_RETURN_TEXT_CHARS), truncated: true, totalChars: details.totalChars,
          } }
        : result;
      return {
        tool: rawName,
        readOnly: false,
        actionId: outcome.id,
        outcome: outcome.status,
        reused,
        error: containsSecretValue(error, secret) ? scrubSecretValue(error, secret) : error,
        warning: toolError
          ? 'The remote MCP tool returned isError: true. Side effects may have occurred. Do not blindly retry. Verify remote state first (ADR-0008).'
          : outcome.status === 'unknown'
            ? 'The remote MCP tool outcome is unknown. Do not blindly retry. Verify remote state first (ADR-0008).'
            : 'The remote MCP tool call failed before completing.',
      };
    }

    const storedOutcome = isPlainObject(outcome.result) ? outcome.result : { text: String(outcome.result ?? ''), content: [] };
    if (storedOutcome.redacted === true || isPlainObject(storedOutcome.resolution)) {
      // An operator can confirm the effect, but cannot supply the remote tool's response.
      this.recordRecentCall({ tool: rawName, mode: 'action', status: 'success', actionId: outcome.id, reused });
      return {
        tool: rawName, readOnly: false, actionId: outcome.id, outcome: 'success' as const, reused,
        ...(isPlainObject(storedOutcome.resolution)
          ? { resolvedByOperator: true, reasonCode: storedOutcome.resolution.reasonCode }
          : { redacted: true }),
      };
    }
    const recorded = call.record(
      'mcp_call',
      {
        tool: rawName,
        arguments: toolArgs,
        actionId: outcome.id,
        reused,
        ...storedOutcome,
      },
      { origin: 'external' },
    );

    const hasStoredContent = Array.isArray(storedOutcome.content) && storedOutcome.content.length > 0;
    const hasStoredStructured = storedOutcome.structuredContent !== undefined;
    const returned = formatMcpCallResult(
      {
        isError: storedOutcome.isError === true,
        content: hasStoredContent
          ? storedOutcome.content
          : !hasStoredStructured && typeof storedOutcome.text === 'string' && storedOutcome.text
            ? [{ type: 'text', text: storedOutcome.text }]
            : [],
        ...(hasStoredStructured ? { structuredContent: storedOutcome.structuredContent } : {}),
      },
      secret,
      MAX_RETURN_TEXT_CHARS,
      recorded.sourceId,
    );
    const storedTotalChars = typeof storedOutcome.totalChars === 'number' && Number.isFinite(storedOutcome.totalChars)
      ? storedOutcome.totalChars
      : returned.totalChars;
    if (storedTotalChars > returned.totalChars) {
      returned.totalChars = storedTotalChars;
    }
    if (storedOutcome.truncated === true || returned.truncated) {
      returned.truncated = true;
      returned.note = `Output truncated to ${MAX_RETURN_TEXT_CHARS} characters (total ${returned.totalChars}). Use read_event with id "${recorded.sourceId}" and offset to read more.`;
    }

    this.recordRecentCall({
      tool: rawName,
      mode: 'action',
      status: 'success',
      actionId: outcome.id,
      sourceId: recorded.sourceId,
      reused,
      isError: returned.isError,
      preview: returned.text.slice(0, 160),
    });

    return {
      tool: rawName,
      readOnly: false,
      actionId: outcome.id,
      outcome: 'success' as const,
      reused,
      sourceId: recorded.sourceId,
      isError: returned.isError,
      text: returned.text,
      content: returned.content,
      truncated: returned.truncated,
      totalChars: returned.totalChars,
      ...(returned.note ? { note: returned.note } : {}),
      ...(returned.structuredContent !== undefined ? { structuredContent: returned.structuredContent } : {}),
    };
  }

  private resourceAllowed(uri: string): boolean {
    const prefixes = this.settings.allowedResourceUriPrefixes;
    if (prefixes === undefined) return true;
    if (!prefixes.some(prefix => uri.startsWith(prefix))) return false;
    // A literal prefix alone would permit paths like file:///public/%2e%2e/private.
    try {
      const path = decodeURIComponent(uri.split(/[?#]/, 1)[0]!);
      return !path.split(/[\\/]/).includes('..') && !/[\u0000-\u001f]/.test(path);
    } catch {
      return false;
    }
  }

  /** List read-only resources from the remote MCP server (`resources/list`). */
  async listResources(args: { cursor?: string } = {}, call: AppCall) {
    const secret = this.readSecret();
    this.assertNoSecretInArgs(secret, args.cursor);
    try {
      await this.preflightTransport(call.signal);
      this.consumeQuota();
      const cursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined;
      const result = await this.client.listResources(cursor, call.signal);
      call.signal.throwIfAborted();
      return { ...result, resources: result.resources.filter(item =>
        isPlainObject(item) && typeof item.uri === 'string' && this.resourceAllowed(item.uri)) };
    } catch (error) {
      rethrowScrubbedError(error, secret);
    }
  }

  /** Read a remote MCP resource (`resources/read`) and persist provenance via `call.record('mcp_resource', ...)`. */
  async readResource(args: { uri: string }, call: AppCall) {
    const secret = this.readSecret();
    this.assertNoSecretInArgs(secret, args.uri);
    const uri = typeof args.uri === 'string' ? args.uri.trim() : '';
    if (!uri) {
      throw new ActionNotDispatchedError('Resource uri must not be empty.');
    }
    if (!this.resourceAllowed(uri)) {
      const message = 'MCP resource read refused before dispatch by allowedResourceUriPrefixes.';
      this.recordRecentCall({ tool: 'resource:(denied)', mode: 'read', status: 'failed', error: message });
      throw new ActionNotDispatchedError(message);
    }
    let fullFormatted: ReturnType<typeof formatMcpResourceResult>;
    let recorded: { sourceId: string };
    let returned: ReturnType<typeof formatMcpResourceResult>;
    try {
      await this.preflightTransport(call.signal);
      this.consumeQuota();
      const rawResult = await this.client.readResource(uri, call.signal);
      call.signal.throwIfAborted();

      if (this.settings.allowedResourceUriPrefixes !== undefined && isPlainObject(rawResult)
          && Array.isArray(rawResult.contents) && rawResult.contents.some(item =>
            isPlainObject(item) && typeof item.uri === 'string' && item.uri && !this.resourceAllowed(item.uri))) {
        throw new Error('MCP resource response includes a URI outside allowedResourceUriPrefixes.');
      }
      fullFormatted = formatMcpResourceResult(uri, rawResult, secret, MAX_STORED_TEXT_CHARS);
      recorded = call.record(
        'mcp_resource',
        {
          uri: fullFormatted.uri,
          contents: fullFormatted.contents,
          text: fullFormatted.text,
        },
        { origin: 'external' },
      );
      returned = formatMcpResourceResult(uri, rawResult, secret, MAX_RETURN_TEXT_CHARS, recorded.sourceId);
    } catch (error) {
      rethrowScrubbedError(error, secret);
    }

    this.recordRecentCall({
      tool: `resource:${fullFormatted.uri}`,
      mode: 'read',
      status: 'success',
      sourceId: recorded.sourceId,
      preview: returned.text.slice(0, 160),
    });

    return {
      uri: returned.uri,
      sourceId: recorded.sourceId,
      contents: returned.contents,
      text: returned.text,
      truncated: returned.truncated,
      totalChars: returned.totalChars,
      ...(returned.note ? { note: returned.note } : {}),
    };
  }

  /** Read-only declarative WebUI view returning cached tools and recent call summaries from `ctx.storage` (never secrets). */
  view(args: { query?: string; limit?: number | string; offset?: number | string } = {}): McpBridgeViewData {
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const parsedLimit = typeof args.limit === 'string' && /^\d+$/.test(args.limit.trim())
      ? Number.parseInt(args.limit.trim(), 10)
      : args.limit;
    const parsedOffset = typeof args.offset === 'string' && /^\d+$/.test(args.offset.trim())
      ? Number.parseInt(args.offset.trim(), 10)
      : args.offset;
    const limit = typeof parsedLimit === 'number' && Number.isSafeInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 200)
      : 50;
    const offset = typeof parsedOffset === 'number' && Number.isSafeInteger(parsedOffset) && parsedOffset >= 0
      ? parsedOffset
      : 0;

    const cache = this.getCachedToolsState();
    const visibleTools = (cache?.tools ?? [])
      .filter(tool => this.isRemoteToolAllowed(tool.name))
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        readOnly: this.isCachedToolReadOnly(tool),
      }));

    const recentCalls = this.getRecentCalls();
    const items: AppDeclarativeViewItem[] = [];

    for (const tool of visibleTools) {
      items.push({
        id: `tool:${tool.name}`,
        title: tool.name,
        subtitle: tool.description || 'Remote MCP tool',
        meta: `${tool.readOnly ? 'read-only' : 'action'} · tool`,
        ...(cache ? { createdAt: new Date(cache.updatedAt).toISOString() } : {}),
      });
    }

    for (const entry of recentCalls) {
      const subtitle = entry.preview
        || (entry.error ? `Error: ${entry.error}` : `${entry.mode} invocation`);
      const metaParts = [
        entry.mode,
        entry.status,
        entry.actionId,
        entry.reused ? 'reused' : undefined,
        entry.isError ? 'tool-error' : undefined,
      ].filter((part): part is string => typeof part === 'string' && part.length > 0);
      items.push({
        id: `call:${entry.id}`,
        title: `${entry.tool} (${entry.status})`,
        subtitle,
        meta: metaParts.join(' · '),
        createdAt: new Date(entry.at).toISOString(),
      });
    }

    const filtered = query
      ? items.filter(item =>
          `${item.id}\n${item.title}\n${item.subtitle ?? ''}\n${item.meta ?? ''}`.toLowerCase().includes(query),
        )
      : items;

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      transport: this.settings.transport,
      tools: visibleTools,
      recentCalls: recentCalls.slice(0, 50),
      ...(cache ? { toolsUpdatedAt: new Date(cache.updatedAt).toISOString() } : {}),
    };
  }

  /** Cleanly terminate any active stdio subprocess or HTTP session state. */
  async dispose(): Promise<void> {
    await this.client.dispose();
  }
}

export function setup(ctx: AppContext, options?: McpBridgeServiceOptions) {
  const settings = normalizeSettings(ctx.settings);
  if (settings.endpoint) {
    parseMcpEndpointUrl(settings.endpoint);
  }
  if (settings.command) {
    validateStdioCommandConfig(settings.command, settings.args);
  }

  const service = new McpBridgeService(ctx, settings, options);
  const toolRef = (op: string) => `${ctx.instanceId}__${op}`;

  ctx.tool({
    name: 'list_tools',
    readOnly: true,
    review: true,
    description:
      `Discover permitted remote MCP tools via tools/list, apply operator allowTools/denyTools filters, refresh the cached directory, and return each tool's description, readOnly flag, and inputSchema.`,
    parameters: {
      type: 'object',
      properties: {
        refresh: {
          type: 'boolean',
          description: 'Fetch a fresh tool list from the remote MCP server (default true; pass false to use cached tools if available)',
        },
      },
      additionalProperties: false,
    },
    execute: (args, call) => service.listTools(args ?? {}, call),
  });

  ctx.tool({
    name: 'call_tool',
    readOnly: false,
    experienceKind: 'mcp_call',
    description:
      `Invoke a permitted remote MCP tool by name and JSON arguments. Operator-declared read-only tools (and tools with annotations.readOnlyHint when trustReadOnlyHint is enabled) record provenance via mcp_read; all other tools run through the OS action ledger under ADR-0008 unknown-outcome guarantees (do not blindly retry unknown outcomes).`,
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: `Exact remote MCP tool name discovered via ${toolRef('list_tools')}`,
        },
        arguments: {
          type: 'object',
          description: 'JSON object of arguments passed to the remote MCP tool (default {})',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    execute: (args, call) => service.callTool(args, call),
  });

  ctx.tool({
    name: 'list_resources',
    readOnly: true,
    review: true,
    description: 'List available read-only resources exposed by the remote MCP server via resources/list.',
    parameters: {
      type: 'object',
      properties: {
        cursor: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          description: 'Optional pagination cursor from a previous list_resources result',
        },
      },
      additionalProperties: false,
    },
    execute: (args, call) => service.listResources(args ?? {}, call),
  });

  ctx.tool({
    name: 'read_resource',
    readOnly: true,
    review: true,
    experienceKind: 'mcp_resource',
    description: 'Read a remote MCP resource by URI via resources/read and record provenance (sourceId).',
    parameters: {
      type: 'object',
      properties: {
        uri: {
          type: 'string',
          minLength: 1,
          maxLength: 2048,
          description: `Resource URI from ${toolRef('list_resources')}`,
        },
      },
      required: ['uri'],
      additionalProperties: false,
    },
    execute: (args, call) => service.readResource(args, call),
  });

  ctx.activity({
    activity: `Use bridged MCP tools and resources (${ctx.instanceId})`,
    tools: ['list_tools', 'call_tool', 'list_resources', 'read_resource'],
    instructions:
      `Inspect available remote MCP tools with ${toolRef('list_tools')} before calling ${toolRef('call_tool')}. Remote tools not marked read-only run through the OS action ledger: if an outcome is unknown, verify remote state before repeating the action.`,
  });

  ctx.manage?.('view', args => service.view(args ?? {}));

  ctx.onDispose(() => service.dispose());
}

export default defineApp({ ...manifest, apiVersion: 3, setup });

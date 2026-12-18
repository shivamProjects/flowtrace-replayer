import * as dns from 'node:dns/promises';
import type { BrowserContext, Route } from '@playwright/test';

export type IpClassification =
  | 'UNSPECIFIED'
  | 'METADATA_LINK_LOCAL'
  | 'LOOPBACK'
  | 'PRIVATE'
  | 'PUBLIC';

export interface SsrfGuardOptions {
  /** Override NODE_ENV === 'production' check (useful in tests). */
  isProduction?: boolean;
  /** Override FLOWTRACE_ALLOW_LOOPBACK_TARGETS. */
  allowLoopback?: boolean;
  /** Override FLOWTRACE_BLOCK_PRIVATE_TARGETS. */
  blockPrivateTargets?: boolean;
  /** Override FLOWTRACE_ALLOWED_TARGET_HOSTS. */
  allowedHosts?: string[];
  /** Enable DNS resolution check (defaults to true in replayer execution boundary). */
  resolveDns?: boolean;
  /** Fail closed on ENOTFOUND / DNS resolution errors (default false for split-horizon VPNs). */
  strictDnsResolution?: boolean;
  /** Custom DNS lookup implementation (for deterministic DNS rebinding tests). */
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  /** Inspect HTTP 3xx Location headers before Chromium follows redirects (default true). */
  inspectRedirects?: boolean;
  /** Maximum response body size in bytes buffered during redirect-safe proxy fulfillment (default 25 MiB). */
  maxResponseBytes?: number;
  /** Optional callback invoked whenever a request or redirect is blocked. */
  onBlocked?: (event: { url: string; reason: string; isRedirect: boolean }) => void;
  /** Optional logger (defaults to console.warn). */
  log?: (msg: string) => void;
}

export class SsrfPolicyError extends Error {
  readonly code = 'SSRF_BLOCKED';
  constructor(
    message: string,
    readonly url: string,
    readonly hostname?: string,
  ) {
    super(message);
    this.name = 'SsrfPolicyError';
  }
}

const MAX_TARGET_URL_LENGTH = 2048;

const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function parseAllowedHosts(override?: string[]): Set<string> {
  if (override) {
    return new Set(override.map((h) => h.trim().toLowerCase()).filter(Boolean));
  }
  const raw = process.env.FLOWTRACE_ALLOWED_TARGET_HOSTS || '';
  return new Set(
    raw
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
}

function parseIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const n = Number.parseInt(part.slice(2), 16);
    return Number.isFinite(n) ? n : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const n = Number.parseInt(part, 8);
    return Number.isFinite(n) ? n : null;
  }
  if (/^(0|[1-9][0-9]*)$/.test(part)) {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Parses standard dotted-quad as well as decimal/octal/hex IPv4 literals
 * (e.g. 2130706433, 0x7f000001, 0177.0.0.1, 127.1) into a 32-bit unsigned int.
 */
export function parseIpv4ToUint32(host: string): number | null {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;

  const nums: number[] = [];
  for (const part of parts) {
    const parsed = parseIpv4Part(part);
    if (parsed === null || parsed < 0) return null;
    nums.push(parsed);
  }

  if (nums.length === 1) {
    const n = nums[0]!;
    return n <= 0xffffffff ? n >>> 0 : null;
  }
  if (nums.length === 2) {
    const a = nums[0]!;
    const b = nums[1]!;
    if (a > 0xff || b > 0xffffff) return null;
    return (((a << 24) | b) >>> 0);
  }
  if (nums.length === 3) {
    const a = nums[0]!;
    const b = nums[1]!;
    const c = nums[2]!;
    if (a > 0xff || b > 0xff || c > 0xffff) return null;
    return (((a << 24) | (b << 16) | c) >>> 0);
  }
  const a = nums[0]!;
  const b = nums[1]!;
  const c = nums[2]!;
  const d = nums[3]!;
  if (a > 0xff || b > 0xff || c > 0xff || d > 0xff) return null;
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function classifyIpv4Uint32(ip: number): IpClassification {
  const b0 = (ip >>> 24) & 0xff;
  const b1 = (ip >>> 16) & 0xff;

  if (b0 === 0) return 'UNSPECIFIED'; // 0.0.0.0/8
  if (b0 === 127) return 'LOOPBACK'; // 127.0.0.0/8
  if (b0 === 169 && b1 === 254) return 'METADATA_LINK_LOCAL'; // 169.254.0.0/16
  if (b0 === 10) return 'PRIVATE'; // 10.0.0.0/8
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return 'PRIVATE'; // 172.16.0.0/12
  if (b0 === 192 && b1 === 168) return 'PRIVATE'; // 192.168.0.0/16
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return 'PRIVATE'; // 100.64.0.0/10 (CGNAT)
  return 'PUBLIC';
}

function expandIpv6ToGroups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf('%');
  const clean = (zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw).toLowerCase();
  if (!clean.includes(':')) return null;

  let working = clean;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const ipv4 = parseIpv4ToUint32(tail);
    if (ipv4 === null) return null;
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16);
    const lo = (ipv4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const parts = s.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };

  const left = parseSide(halves[0] ?? '');
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(halves[1] ?? '');
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function classifyIpAddress(ipOrHost: string): IpClassification | null {
  const ipv4 = parseIpv4ToUint32(ipOrHost);
  if (ipv4 !== null) {
    return classifyIpv4Uint32(ipv4);
  }

  const groups = expandIpv6ToGroups(ipOrHost);
  if (!groups) return null;

  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  if (groups.every((g) => g === 0)) {
    return 'UNSPECIFIED';
  }
  if (groups.slice(0, 7).every((g) => g === 0) && g7 === 1) {
    return 'LOOPBACK';
  }
  if (groups.slice(0, 5).every((g) => g === 0) && g5 === 0xffff) {
    const mappedIpv4 = (((g6 << 16) | g7) >>> 0);
    return classifyIpv4Uint32(mappedIpv4);
  }
  if ((g0 & 0xffc0) === 0xfe80) {
    return 'METADATA_LINK_LOCAL';
  }
  if (
    g0 === 0xfd00 &&
    g1 === 0x0ec2 &&
    groups.slice(2, 7).every((g) => g === 0) &&
    g7 === 0x0254
  ) {
    return 'METADATA_LINK_LOCAL';
  }
  if ((g0 & 0xfe00) === 0xfc00) {
    return 'PRIVATE';
  }

  return 'PUBLIC';
}

function assertIpClassificationAllowed(
  classification: IpClassification,
  hostname: string,
  rawUrl: string,
  opts: {
    isProduction: boolean;
    allowLoopback: boolean;
    blockPrivateTargets: boolean;
    allowedHosts: Set<string>;
  },
): void {
  if (classification === 'UNSPECIFIED' || classification === 'METADATA_LINK_LOCAL') {
    throw new SsrfPolicyError(
      `Target host "${hostname}" is blocked by SSRF policy (metadata/link-local/unspecified address).`,
      rawUrl,
      hostname,
    );
  }

  if (classification === 'LOOPBACK') {
    const allow = opts.allowLoopback || !opts.isProduction;
    if (!allow) {
      throw new SsrfPolicyError(
        `Target host "${hostname}" is blocked in production (loopback address). Set FLOWTRACE_ALLOW_LOOPBACK_TARGETS=true only for local certification.`,
        rawUrl,
        hostname,
      );
    }
    return;
  }

  if (classification === 'PRIVATE' && opts.blockPrivateTargets && !opts.allowedHosts.has(hostname)) {
    throw new SsrfPolicyError(
      `Target host "${hostname}" is blocked by private-network SSRF policy.`,
      rawUrl,
      hostname,
    );
  }
}

function resolvePolicyFlags(options: SsrfGuardOptions) {
  return {
    isProduction: options.isProduction ?? process.env.NODE_ENV === 'production',
    allowLoopback:
      options.allowLoopback ?? process.env.FLOWTRACE_ALLOW_LOOPBACK_TARGETS === 'true',
    blockPrivateTargets:
      options.blockPrivateTargets ?? process.env.FLOWTRACE_BLOCK_PRIVATE_TARGETS === 'true',
    allowedHosts: parseAllowedHosts(options.allowedHosts),
  };
}

/**
 * Synchronous SSRF validation for navigation and subresource URLs.
 *
 * - Enforces http:// or https://, <= 2048 chars, no embedded credentials or control chars.
 * - Always blocks cloud metadata / link-local / unspecified addresses regardless of env flags.
 * - Blocks loopback in production unless FLOWTRACE_ALLOW_LOOPBACK_TARGETS=true.
 * - Allows private enterprise Oracle Fusion targets (RFC1918 / CGNAT / ULA) by default
 *   unless FLOWTRACE_BLOCK_PRIVATE_TARGETS=true.
 */
export function validateExecutionUrl(
  rawUrl: string,
  options: SsrfGuardOptions = {},
): { url: URL; hostname: string } {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || trimmed.length > MAX_TARGET_URL_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new SsrfPolicyError(
      `URL is invalid or contains control characters (max ${MAX_TARGET_URL_LENGTH} chars).`,
      String(rawUrl ?? ''),
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfPolicyError(`URL is unparseable: ${trimmed.slice(0, 120)}`, trimmed);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfPolicyError(
      `Scheme "${parsed.protocol}" is blocked. Only http:// and https:// are allowed.`,
      trimmed,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfPolicyError(
      'URL must not embed username or password credentials.',
      trimmed,
      parsed.hostname,
    );
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');

  if (!hostname) {
    throw new SsrfPolicyError('URL must include a valid hostname.', trimmed);
  }

  if (ALWAYS_BLOCKED_HOSTNAMES.has(hostname)) {
    throw new SsrfPolicyError(
      `Target host "${hostname}" is blocked by SSRF policy.`,
      trimmed,
      hostname,
    );
  }

  const flags = resolvePolicyFlags(options);

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === 'localhost.localdomain'
  ) {
    assertIpClassificationAllowed('LOOPBACK', hostname, trimmed, flags);
    return { url: parsed, hostname };
  }

  const ipClassification = classifyIpAddress(hostname);
  if (ipClassification) {
    assertIpClassificationAllowed(ipClassification, hostname, trimmed, flags);
  }

  return { url: parsed, hostname };
}

/**
 * Execution-boundary URL + DNS SSRF validation.
 *
 * Defaults `resolveDns` to `true` (unless FLOWTRACE_ENFORCE_DNS_SSRF_CHECK=false) so
 * DNS rebinding (TOCTOU) between Cockpit validation and Playwright execution is caught
 * before Chromium connects.
 */
export async function validateExecutionUrlWithDns(
  rawUrl: string,
  options: SsrfGuardOptions = {},
): Promise<{ url: URL; hostname: string }> {
  const validated = validateExecutionUrl(rawUrl, options);
  const envFlag = process.env.FLOWTRACE_ENFORCE_DNS_SSRF_CHECK;
  const shouldResolve =
    options.resolveDns ?? (envFlag !== undefined ? envFlag === 'true' : true);

  if (!shouldResolve) return validated;
  if (classifyIpAddress(validated.hostname) !== null) return validated;

  const lookup =
    options.lookupFn ?? ((host: string) => dns.lookup(host, { all: true }));

  let records: Array<{ address: string }>;
  try {
    records = await lookup(validated.hostname);
  } catch {
    const strictDns =
      options.strictDnsResolution ?? process.env.FLOWTRACE_STRICT_DNS_RESOLUTION === 'true';
    if (strictDns) {
      throw new SsrfPolicyError(
        `Target host "${validated.hostname}" could not be resolved in DNS.`,
        rawUrl,
        validated.hostname,
      );
    }
    return validated;
  }

  const flags = resolvePolicyFlags(options);
  for (const record of records) {
    const cls = classifyIpAddress(record.address);
    if (cls) {
      assertIpClassificationAllowed(cls, validated.hostname, rawUrl, flags);
    }
  }

  return validated;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NON_NETWORK_SCHEMES = new Set(['about:', 'blob:', 'data:']);
const MAX_REDIRECT_HOPS = 10;
const DEFAULT_MAX_PROXY_RESPONSE_BYTES = 25 * 1024 * 1024;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
]);
const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'transfer-encoding',
]);

class ResponseSizeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseSizeLimitError';
  }
}

function buildUpstreamHeaders(rawHeaders: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (lower.startsWith(':') || HOP_BY_HOP_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    out[lower] = v;
  }
  return out;
}

function buildRedirectHeaders(
  currentHeaders: Record<string, string>,
  fromUrl: string,
  toUrl: string,
  downgradedToGet: boolean,
): Record<string, string> {
  const nextHeaders: Record<string, string> = {};
  const sameOrigin = new URL(fromUrl).origin === new URL(toUrl).origin;
  for (const [k, v] of Object.entries(currentHeaders)) {
    const lower = k.toLowerCase();
    if (!sameOrigin && SENSITIVE_REDIRECT_HEADERS.has(lower)) {
      continue;
    }
    if (downgradedToGet && (lower === 'content-length' || lower === 'content-type')) {
      continue;
    }
    nextHeaders[lower] = v;
  }
  return nextHeaders;
}

function extractSetCookies(headers: Headers): string[] {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    return getSetCookie.call(headers);
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

function mergeRedirectCookies(
  existingCookie: string | undefined,
  setCookies: string[],
  fromUrl: string,
  toUrl: string,
): string | undefined {
  const fromOrigin = new URL(fromUrl);
  const toOrigin = new URL(toUrl);
  if (fromOrigin.origin !== toOrigin.origin) {
    return undefined;
  }
  const jar = new Map<string, string>();
  if (existingCookie) {
    for (const part of existingCookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) {
        jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
      }
    }
  }
  for (const raw of setCookies) {
    const nv = raw.split(';', 1)[0];
    const idx = nv.indexOf('=');
    if (idx > 0) {
      jar.set(nv.slice(0, idx).trim(), nv.slice(idx + 1).trim());
    }
  }
  if (jar.size === 0) return undefined;
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function buildFulfillHeaders(
  headers: Headers,
  bodyLength: number,
  accumulatedSetCookies: string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower) || lower === 'set-cookie') {
      return;
    }
    out[lower] = value;
  });
  if (accumulatedSetCookies.length > 0) {
    out['set-cookie'] = accumulatedSetCookies.join('\n');
  }
  out['content-length'] = String(bodyLength);
  return out;
}

/**
 * Streams an upstream HTTP(S) response with an active byte-counter abort (`AbortController`
 * + `reader.cancel()`) so oversized chunked, compressed, or mislabeled responses are aborted
 * during download rather than buffered in full before checking size.
 */
async function fetchBoundedResponse(
  targetUrl: string,
  method: string,
  headers: Record<string, string>,
  postData: Buffer | string | undefined,
  maxResponseBytes: number,
): Promise<{ status: number; headers: Headers; body: Buffer }> {
  const controller = new AbortController();
  const hasBody =
    method !== 'GET' &&
    method !== 'HEAD' &&
    postData !== undefined &&
    (typeof postData === 'string' ? postData.length > 0 : postData.byteLength > 0);
  const bodyInit = hasBody
    ? typeof postData === 'string'
      ? postData
      : new Uint8Array(postData)
    : undefined;

  const response = await fetch(targetUrl, {
    method,
    headers,
    body: bodyInit,
    redirect: 'manual',
    signal: controller.signal,
  });

  const declaredHeader = response.headers.get('content-length');
  if (declaredHeader !== null) {
    const declaredLen = Number(declaredHeader);
    if (Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
      controller.abort();
      throw new ResponseSizeLimitError(
        `Response Content-Length (${declaredLen}) exceeded limit (${maxResponseBytes} bytes)`,
      );
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > maxResponseBytes) {
            await reader.cancel().catch(() => {});
            controller.abort();
            throw new ResponseSizeLimitError(
              `Response stream (${totalBytes} bytes) exceeded limit (${maxResponseBytes} bytes)`,
            );
          }
          chunks.push(Buffer.from(value));
        }
      }
    } catch (err) {
      if (err instanceof ResponseSizeLimitError) {
        throw err;
      }
      controller.abort();
      throw err;
    }
  }

  const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
  return {
    status: response.status,
    headers: response.headers,
    body,
  };
}

/**
 * Installs a context-wide Playwright `context.route` SSRF guard covering:
 * - Top-level `page.goto(...)` navigations and new tabs/popups
 * - Subresource requests (`<img>`, `<iframe>`, `<script>`, `fetch()`, XHR)
 * - Execution-time DNS resolution (catching DNS rebinding / TOCTOU)
 * - Bounded-stream response enforcement (aborting oversized streams mid-download)
 * - HTTP 3xx `Location` validation across multi-hop redirect chains (up to 10 hops)
 */
export async function installSsrfContextGuard(
  context: BrowserContext,
  options: SsrfGuardOptions = {},
): Promise<void> {
  const inspectRedirects = options.inspectRedirects ?? true;
  const maxResponseBytes =
    options.maxResponseBytes ??
    (Number(process.env.FLOWTRACE_MAX_PROXY_RESPONSE_BYTES) || DEFAULT_MAX_PROXY_RESPONSE_BYTES);
  const log = options.log ?? ((msg: string) => console.warn(msg));

  const blockRoute = async (route: Route, targetUrl: string, reason: string, isRedirect: boolean) => {
    log(`[ssrf-guard] BLOCKED ${isRedirect ? 'redirect ' : ''}${targetUrl} — ${reason}`);
    options.onBlocked?.({ url: targetUrl, reason, isRedirect });
    await route.abort('blockedbyclient').catch(() => {});
  };

  await context.route('**/*', async (route) => {
    const request = route.request();
    const requestUrl = request.url();

    let scheme = '';
    try {
      scheme = new URL(requestUrl).protocol;
    } catch {
      await blockRoute(route, requestUrl, 'Unparseable URL', false);
      return;
    }

    if (NON_NETWORK_SCHEMES.has(scheme)) {
      await route.continue().catch(() => {});
      return;
    }

    try {
      await validateExecutionUrlWithDns(requestUrl, options);
    } catch (err: any) {
      await blockRoute(route, requestUrl, err?.message || 'Blocked by SSRF policy', false);
      return;
    }

    if (!inspectRedirects) {
      await route.continue().catch(() => {});
      return;
    }

    try {
      let currentUrl = requestUrl;
      let currentMethod = request.method();
      const rawHeaders = await request.allHeaders().catch(() => ({ ...request.headers() }));
      let currentHeaders = buildUpstreamHeaders(rawHeaders);
      let currentPostData: Buffer | string | undefined = request.postDataBuffer() ?? undefined;
      const accumulatedSetCookies: string[] = [];

      let res = await fetchBoundedResponse(
        currentUrl,
        currentMethod,
        currentHeaders,
        currentPostData,
        maxResponseBytes,
      );

      for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
        accumulatedSetCookies.push(...extractSetCookies(res.headers));

        if (!REDIRECT_STATUSES.has(res.status)) {
          await route
            .fulfill({
              status: res.status,
              headers: buildFulfillHeaders(res.headers, res.body.byteLength, accumulatedSetCookies),
              body: res.body,
            })
            .catch(() => {});
          return;
        }

        const location = res.headers.get('location');
        if (!location) {
          await route
            .fulfill({
              status: res.status,
              headers: buildFulfillHeaders(res.headers, res.body.byteLength, accumulatedSetCookies),
              body: res.body,
            })
            .catch(() => {});
          return;
        }

        let resolvedLocation: string;
        try {
          resolvedLocation = new URL(location, currentUrl).toString();
        } catch {
          await blockRoute(route, location, 'Unparseable redirect Location URL', true);
          return;
        }

        try {
          await validateExecutionUrlWithDns(resolvedLocation, options);
        } catch (err: any) {
          await blockRoute(
            route,
            resolvedLocation,
            err?.message || 'Redirect target blocked by SSRF policy',
            true,
          );
          return;
        }

        // RFC 9110 redirect method semantics:
        // - 301/302: only POST is rewritten to GET (PUT/PATCH/DELETE/GET/HEAD preserve method)
        // - 303: any method other than GET/HEAD is rewritten to GET
        // - 307/308: method and body are preserved
        const downgradedToGet =
          res.status === 303
            ? currentMethod !== 'GET' && currentMethod !== 'HEAD'
            : res.status === 301 || res.status === 302
              ? currentMethod === 'POST'
              : false;

        if (downgradedToGet) {
          currentMethod = 'GET';
          currentPostData = undefined;
        }

        const hopSetCookies = extractSetCookies(res.headers);
        currentHeaders = buildRedirectHeaders(currentHeaders, currentUrl, resolvedLocation, downgradedToGet);
        const mergedCookie = mergeRedirectCookies(
          currentHeaders['cookie'],
          hopSetCookies,
          currentUrl,
          resolvedLocation,
        );
        if (mergedCookie) {
          currentHeaders['cookie'] = mergedCookie;
        }
        currentUrl = resolvedLocation;
        res = await fetchBoundedResponse(
          currentUrl,
          currentMethod,
          currentHeaders,
          currentPostData,
          maxResponseBytes,
        );
      }

      await blockRoute(route, currentUrl, `Exceeded max redirect hops (${MAX_REDIRECT_HOPS})`, true);
    } catch (err: any) {
      if (err instanceof ResponseSizeLimitError) {
        await blockRoute(route, requestUrl, err.message, false);
        return;
      }
      // Upstream connection failure/reset (e.g. unreachable host) — let Playwright fail naturally.
      await route.abort('failed').catch(() => {});
    }
  });
}

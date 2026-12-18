# SSRF Execution-Boundary Enforcement (`TRACE-118` / `TRACE-123`)

## 1. Threat Model & Execution Boundary

`flowtrace-replayer` runs headless Chromium inside the worker container/VPC to replay recorded flows against target applications (including private RFC1918 Oracle Fusion ERP instances). Because recordings and target URLs are untrusted inputs, Cockpit ingress validation (`flowtrace/app/src/server/security/urlPolicy.ts`) cannot prevent execution-time attacks inside the worker:

- **DNS Rebinding (TOCTOU)**: A domain resolves to a public IP during Cockpit validation and rebinds to `169.254.169.254` or `127.0.0.1` when Chromium connects.
- **HTTP 3xx Redirects**: A valid public/enterprise URL returns `302 Found -> http://169.254.169.254/latest/meta-data/`.
- **Subresource, Popup, and Iframe SSRF**: A compromised or malicious page embeds `<img src="http://169.254.169.254/...">`, `<iframe src="...">`, `window.open(...)`, or `fetch(...)`.

## 2. Replayer Controls (`engine/ssrfGuard.ts`)

1. **Pre-navigation check (`engine/actions.ts` -> `assertNavigable`)**:
   - Delegates to `validateExecutionUrl(rawUrl)`.
   - Allows only `http://` and `https://` (`<= 2048` chars, no embedded credentials or control characters).
   - Always blocks cloud metadata, link-local, and unspecified addresses (`169.254.0.0/16`, `fd00:ec2::254`, `fe80::/10`, `0.0.0.0/8`, `::`, `metadata`, `metadata.google.internal`, `metadata.goog`, `instance-data`, obfuscated decimal/hex/octal IPv4 literals, and IPv4-mapped IPv6 literals) regardless of `REPLAY_ALLOW_PRIVATE_HOSTS` or `FLOWTRACE_ALLOW_LOOPBACK_TARGETS`.
2. **Context-wide interception (`engine/main.ts` -> `installSsrfContextGuard`)**:
   - Registers `context.route('**/*', ...)` before the first navigation, covering the main page, popups/new tabs, iframes, and all subresources.
   - Runs `validateExecutionUrlWithDns(request.url())` (DNS resolution enabled by default at execution time).
   - Uses bounded streaming `fetch(..., { redirect: 'manual', signal })` (`fetchBoundedResponse`) with `AbortController` + `ReadableStream` byte counting (`FLOWTRACE_MAX_PROXY_RESPONSE_BYTES`, default `25 MiB`) so oversized chunked, compressed, mislabeled `Content-Length`, or redirect responses abort mid-download before buffering.
   - Inspects `301`/`302`/`303`/`307`/`308` `Location` headers via `validateExecutionUrlWithDns(resolvedLocation)` **before** following any redirect hop (up to 10 hops), strips sensitive headers (`Authorization`, `Cookie`, `Proxy-Authorization`, `X-API-Key`) on cross-origin redirects, forwards `Set-Cookie` headers, and applies RFC 9110 method semantics (`301`/`302`: `POST -> GET` only; `303`: non-`GET`/`HEAD` `-> GET`; `307`/`308`: method & body preserved).

## 3. Environment Variables

| Variable | Default | Behavior |
|---|---|---|
| `FLOWTRACE_ALLOW_LOOPBACK_TARGETS` | `false` | When `NODE_ENV === 'production'`, loopback (`127.0.0.0/8`, `localhost`, `::1`) is blocked unless set to `'true'` (for local certification only). |
| `FLOWTRACE_BLOCK_PRIVATE_TARGETS` | `false` | Private RFC1918 / CGNAT / ULA targets (Oracle Fusion) are **allowed by default**; set `'true'` to block private IPs. |
| `FLOWTRACE_ALLOWED_TARGET_HOSTS` | `""` | Comma-separated host allowlist overriding `FLOWTRACE_BLOCK_PRIVATE_TARGETS=true`. |
| `FLOWTRACE_ENFORCE_DNS_SSRF_CHECK` | `true` (in replayer) | Performs `dns.lookup(..., { all: true })` before each request/redirect. |
| `FLOWTRACE_STRICT_DNS_RESOLUTION` | `false` | When `'true'`, `ENOTFOUND` / DNS errors fail closed (`SsrfPolicyError`); when `'false'`, split-horizon hostnames are left to Chromium's resolver. |
| `FLOWTRACE_MAX_PROXY_RESPONSE_BYTES` | `26214400` (`25 MiB`) | Maximum streamed response bytes (post-decompression) before aborting mid-download. |

## 4. Known Trade-offs & Mandatory Production Egress Controls

- **Buffered `route.fulfill` handoff & container memory limits**: While `fetchBoundedResponse` aborts oversized downloads mid-stream at `FLOWTRACE_MAX_PROXY_RESPONSE_BYTES` (`25 MiB`), responses up to that cap are still held in Node.js memory for `route.fulfill(...)`. Production worker containers must enforce hard process/container memory limits (e.g., `--max-old-space-size` and cgroup/Pod memory limits) alongside `FLOWTRACE_MAX_PROXY_RESPONSE_BYTES`.
- **Playwright `route.fulfill` redirect trade-off**: Because Playwright's `context.route` does not re-intercept subsequent hops triggered by `route.fulfill({ status: 302 })`, `installSsrfContextGuard` validates and resolves redirects internally across up to 10 hops to guarantee every hop is SSRF-checked. As a result, Chromium's `page.url()` reflects the initial request URL on top-level redirects unless the page navigates client-side.
- **Defense-in-depth infrastructure controls (Required for Production)**:
  - **Host/VPC Firewall**: Block `169.254.169.254/32` and `fd00:ec2::254/128` at the worker container/VPC egress firewall.
  - **Cloud Instance Metadata**: Require **IMDSv2** with `HttpPutResponseHopLimit=1` so containerized workers cannot reach host IMDS even if an OS-level bypass existed.
  - **Private Egress Scoping**: Restrict worker VPC security groups to approved customer Oracle Fusion / ERP CIDR ranges and required control-plane endpoints.

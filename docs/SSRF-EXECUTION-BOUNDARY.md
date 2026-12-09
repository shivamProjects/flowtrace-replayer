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
   - Uses `await route.fetch({ maxRedirects: 0 })` and inspects `301`/`302`/`303`/`307`/`308` `Location` headers via `validateExecutionUrlWithDns(resolvedLocation)` **before** Chromium follows any redirect hop (including multi-hop redirect chains).
   - Preserves HTTP method, request body, custom headers, and `Set-Cookie` / response headers via `route.fulfill({ response })`.

## 3. Environment Variables

| Variable | Default | Behavior |
|---|---|---|
| `FLOWTRACE_ALLOW_LOOPBACK_TARGETS` | `false` | When `NODE_ENV === 'production'`, loopback (`127.0.0.0/8`, `localhost`, `::1`) is blocked unless set to `'true'` (for local certification only). |
| `FLOWTRACE_BLOCK_PRIVATE_TARGETS` | `false` | Private RFC1918 / CGNAT / ULA targets (Oracle Fusion) are **allowed by default**; set `'true'` to block private IPs. |
| `FLOWTRACE_ALLOWED_TARGET_HOSTS` | `""` | Comma-separated host allowlist overriding `FLOWTRACE_BLOCK_PRIVATE_TARGETS=true`. |
| `FLOWTRACE_ENFORCE_DNS_SSRF_CHECK` | `true` (in replayer) | Performs `dns.lookup(..., { all: true })` before each request/redirect. |
| `FLOWTRACE_STRICT_DNS_RESOLUTION` | `false` | When `'true'`, `ENOTFOUND` / DNS errors fail closed (`SsrfPolicyError`); when `'false'`, split-horizon hostnames are left to Chromium's resolver. |

## 4. Known Trade-offs & Mandatory Production Egress Controls

- **Large-response buffering**: `route.fetch({ maxRedirects: 0 })` + `route.fulfill({ response })` buffers responses in Node.js memory before fulfilling to Chromium (verified up to 2 MB in `checks/ssrfGuard.mjs`). Very large file downloads (hundreds of MB) should not be routed through unstreamed memory buffering if added in future workflows.
- **Defense-in-depth infrastructure controls (Required for Production)**:
  - **Host/VPC Firewall**: Block `169.254.169.254/32` and `fd00:ec2::254/128` at the worker container/VPC egress firewall.
  - **Cloud Instance Metadata**: Require **IMDSv2** with `HttpPutResponseHopLimit=1` so containerized workers cannot reach host IMDS even if an OS-level bypass existed.
  - **Private Egress Scoping**: Restrict worker VPC security groups to approved customer Oracle Fusion / ERP CIDR ranges and required control-plane endpoints.

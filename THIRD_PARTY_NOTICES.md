# Third-Party Notices

AI Enterprise Gateway is licensed under the Apache License, Version 2.0 (see [LICENSE](LICENSE)). This file records third-party software components, base images, fonts, and vector icon assets bundled into or redistributed with the project, along with their licenses and trademark attributions.

For the full transitive dependency inventory of a given release (including exact resolved versions and upstream package licenses), inspect the CycloneDX/SPDX Software Bill of Materials (SBOM) produced by the container release pipeline (`.github/workflows/release-containers.yml`) alongside `pnpm-lock.yaml`.

## 1. LiteLLM OSS vs. Enterprise License Boundary

The Gateway container (`gateway/Dockerfile`) builds on top of the upstream `ghcr.io/berriai/litellm` container image published by BerriAI (`https://github.com/BerriAI/litellm`).

- **Dual-surface repository note:** The upstream LiteLLM project distributes its core open-source proxy under the **MIT License**, while the same repository and `main-stable` image also contain proprietary commercial modules (for example under `enterprise/` / `litellm_enterprise`) governed by BerriAI's separate Enterprise license.
- **How this project uses LiteLLM:** AI Enterprise Gateway relies strictly on LiteLLM's MIT-licensed open-source proxy routing, custom callback hooks, database-backed model routing (`store_model_in_db: true`), and core key/spend tables. It disables LiteLLM's built-in admin UI (`DISABLE_ADMIN_UI=true`) and OpenAPI docs (`NO_DOCS=True`). All RBAC, SSO, SCIM, SAML 2.0, hierarchical budget enforcement, token brokering, Model Armor scanning, audit logging, and FinOps dashboards are implemented in this repository's own Apache-2.0-licensed Control Plane and Gateway callbacks.
- **Customer obligation:** Do not pass a LiteLLM Enterprise license key or enable LiteLLM Enterprise-only features unless your organization holds a separate commercial agreement with BerriAI. Review the upstream `LICENSE` files inside the pinned `ghcr.io/berriai/litellm` image during your own procurement and legal review.

## 2. Derived Source, Visualizations, and Vector Icons

### `Javis603/token-monitor` (MIT License)

- Source: <https://github.com/Javis603/token-monitor>
- Copyright (c) 2026 Javis
- Used for:
  - Antigravity route and placeholder model alias canonicalization (`packages/shared/src/pricing.ts`).
  - Additive throughput velocity calculation (`tok/s` and `TPM`), 5-level quantile calendar heatmap intensity, engagement streak counters, and OHLC K-line burn-rate volatility aggregation (`packages/shared/src/pricing.ts`, `apps/web/src/components/charts/TokenMonitorWidgets.tsx`).
  - Brand vector SVG paths in `apps/web/src/components/icons/BrandIcons.tsx` (Google Antigravity, Gemini, Anthropic Claude, OpenAI, and xAI Grok), originally distributed under MIT via Lobe Icons / `token-monitor`.

```text
MIT License

Copyright (c) 2026 Javis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### `homarr-labs/dashboard-icons` (Apache License 2.0)

- Source: <https://github.com/homarr-labs/dashboard-icons> (<https://dashboardicons.com/icons/github-copilot>)
- License: Apache License, Version 2.0 (see [LICENSE](LICENSE) for full terms).
- Used for: Monochrome GitHub Copilot vector icon path (`GitHubCopilotLogo` in `apps/web/src/components/icons/BrandIcons.tsx` and `GITHUB_COPILOT_PATH` in `client/agy-connect-vscode/src/brand.js`).

## 3. Bundled Fonts and Web Console Packages (`apps/web`)

To support air-gapped deployments with a strict `font-src 'self'` Content Security Policy, the web console bundles its own `.woff2` font files from Fontsource instead of loading fonts from external CDNs.

| Package | Version (at v2.0.0) | License | Role |
| :--- | :--- | :--- | :--- |
| `@fontsource/inter` | `6.0.3` | SIL OFL 1.1 (fonts) / MIT (package wrapper) | Primary UI sans-serif typeface |
| `@fontsource/jetbrains-mono` | `6.0.3` | SIL OFL 1.1 (fonts) / MIT (package wrapper) | Monospace typeface for IDs, code, and logs |
| `@fontsource/noto-sans-thai` | `6.0.1` | SIL OFL 1.1 (fonts) / MIT (package wrapper) | Thai script typeface for bilingual `/me` portal |
| `react`, `react-dom` | `19.1.0` | MIT | Web UI rendering runtime |
| `framer-motion` | `11.18.2` | MIT | UI transitions and motion primitives |
| `lucide-react` | `0.475.0` | ISC | Monoline UI icons |

**SIL Open Font License 1.1 note:** The Inter, JetBrains Mono, and Noto Sans Thai font software packages are licensed under the SIL Open Font License, Version 1.1 (<https://openfontlicense.org/open-font-license-official-text/>). These fonts may be embedded, bundled, and redistributed freely with software, provided the font files themselves are not sold individually and derivative font files do not use any Reserved Font Name. Full upstream `LICENSE` files are preserved inside each installed `@fontsource/*` package in `node_modules/`.

**ISC License notice (`lucide-react`):** `lucide-react` is distributed under the ISC License (portions derived from Feather Icons, MIT). Full copyright and permission notices are preserved in `node_modules/lucide-react/LICENSE`.

## 4. Control Plane API & Shared Packages (`apps/api`, `packages/shared`)

| Package | Version (at v2.0.0) | License | Role |
| :--- | :--- | :--- | :--- |
| `fastify` | `5.12.10` | MIT | HTTP API framework |
| `@fastify/cors` | `10.1.0` | MIT | Cross-origin resource sharing middleware |
| `@fastify/static` | `10.1.12` | MIT | Static SPA asset serving |
| `jose` | `6.0.12` | MIT | JWS/JWT/JWKS and ES256/DPoP cryptography |
| `zod` | `4.6.7` | MIT | Runtime request and config schema validation |
| `pg` | `8.16.3` | MIT | PostgreSQL client |
| `ioredis` | `5.6.1` | MIT | Memorystore Redis client |
| `typescript` | `5.9.3` | Apache-2.0 | TypeScript compiler (build/typecheck) |

Development and build tooling declared in workspace `package.json` files (not shipped in the runtime bundle except where referenced as build steps) includes `vite` (MIT), `@vitejs/plugin-react` (MIT), `tailwindcss` and `@tailwindcss/vite` (MIT), `vitest` (MIT), `tsx` (MIT), and `concurrently` (MIT).

## 5. Gateway Python Dependencies (`gateway/Dockerfile`)

| Package | License | Role |
| :--- | :--- | :--- |
| `berriai/litellm` | MIT (OSS core); see Section 1 | Upstream LLM proxy base image |
| `redis` (`8.1.0`) | MIT | Redis async client for Lua budget and auth lookups |
| `cryptography` | Dual Apache-2.0 / BSD-3-Clause | X.509, HMAC, and ES256/DPoP verification |
| `google-cloud-pubsub` | Apache-2.0 | Budget alert publishing |
| `google-cloud-bigquery` | Apache-2.0 | Split-plane FinOps and SOC audit inserts |
| `google-auth` | Apache-2.0 | Google Cloud ADC and OIDC/IAM token verification |
| `httpx` | BSD-3-Clause | Async HTTP client for Model Armor and relay calls |
| `opentelemetry-exporter-otlp-proto-http` | Apache-2.0 | OTLP protobuf definitions and HTTP export |
| `uv` (build stage only; removed from final image) | Dual Apache-2.0 / MIT | Python package installer |

The upstream LiteLLM base image also bundles transitive Python and runtime libraries including `prisma` (Apache-2.0), `fastapi` (MIT), `uvicorn` (BSD-3-Clause), and Wolfi/Alpine base OS packages.

## 6. Workstation Clients (`client/`)

- **`client/agy-connect` (Go CLI):** Built with the Go 1.25 standard library only (**BSD-3-Clause**, <https://go.dev/LICENSE>). Contains zero external Go module dependencies (enforced in CI).
- **`client/agy-connect-vscode` (VS Code / Antigravity extension):** Built with zero external runtime npm dependencies, using Node.js built-in modules and the VS Code extension host API.

## 7. Container Base Images, Sidecars, and Evaluation Runner

| Image / Component | License | Role |
| :--- | :--- | :--- |
| `otelcol-google` (`us-docker.pkg.dev/cloud-ops-agents-artifacts/google-cloud-opentelemetry-collector/otelcol-google`) | Apache-2.0 | Sidecar OpenTelemetry collector exporting trace spans to Cloud Trace |
| `node` (`node:24-slim`) | MIT (Node.js) / Debian system package licenses | Control Plane builder/runtime and `eval-runner` base |
| `golang` (`golang:1.25-alpine`) | BSD-3-Clause (Go) / Alpine system package licenses | Build-stage cross-compilation of `agy-connect` |
| `eval-runner` system tools (`ca-certificates`, `curl`, `git`, `python3`, `procps`, `util-linux`, `iproute2`) | Respective Debian package licenses (GPL-2.0, GPL-3.0, LGPL, MIT, BSD, PSF-2.0) | Sandboxing (`unshare`, `setpriv`), diff application, and test execution inside the optional `agy-eval-runner` Cloud Run job |
| `agy` CLI (installed inside optional `eval-runner` image) | Subject to Google Antigravity terms of service | Agent binary evaluated in optional offline evaluation runs |

## 8. Apache-2.0 Section 4(d) Notice Preservation

Where an upstream component licensed under Apache License 2.0 distributes a `NOTICE` file (including `otelcol-google`, `google-cloud-*`, `google-auth`, `opentelemetry-*`, `cryptography`, `prisma`, and `typescript`), its `NOTICE` file is retained inside the installed package directory in the built container image or `node_modules/`. When redistributing modified source or container images derived from this repository, retain this `THIRD_PARTY_NOTICES.md` file alongside those upstream `NOTICE` files and [LICENSE](LICENSE).

## 9. Vendor Icon Trademark Disclaimers

The web console (`apps/web/src/components/icons/BrandIcons.tsx`) and extension (`client/agy-connect-vscode/src/brand.js`) display third-party product names and monochrome or brand-colored vector icons strictly to identify supported model providers, cloud platforms, and coding tools. Inclusion does not imply endorsement, sponsorship, or affiliation. All trademarks and logos remain the property of their respective owners, including:

- **Google, Google Cloud, Vertex AI, Model Armor, Gemini, and Antigravity** (Google LLC)
- **GitHub and GitHub Copilot** (GitHub, Inc.)
- **Anthropic and Claude** (Anthropic, PBC)
- **OpenAI and Codex** (OpenAI, L.L.C.)
- **xAI and Grok** (X.AI Corp.)
- **Meta and Llama** (Meta Platforms, Inc.)
- **Mistral AI** (Mistral AI SAS)
- **DeepSeek** (Hangzhou DeepSeek Artificial Intelligence Basic Technology Research Co., Ltd.)
- **Microsoft, Azure, and Visual Studio Code** (Microsoft Corporation)
- **Amazon Web Services and Amazon Bedrock** (Amazon.com, Inc. or its affiliates)
- **Alibaba Cloud and Qwen** (Alibaba Group Holding Limited)
- **Groq** (Groq, Inc.)
- **Together AI** (Together Computer, Inc.)
- **OpenRouter** (OpenRouter, Inc.)
- **AI21 Labs** (AI21 Labs Ltd.)
- **Z.ai** (Zhipu AI / Z.ai)
- **Writer** (Writer, Inc.)
- **Moonshot AI** (Moonshot AI)
- **MiniMax** (MiniMax)

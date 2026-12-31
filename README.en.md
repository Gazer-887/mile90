# Mile90 (九十里路)

**An open-source, transparent, local-first desktop and CLI agent workbench.**

[简体中文](README.md) | English

[![CI](https://github.com/Gazer-887/mile90/actions/workflows/ci.yml/badge.svg)](https://github.com/Gazer-887/mile90/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
![Platform: Windows x64](https://img.shields.io/badge/Platform-Windows%20x64-lightgrey.svg)
![Node.js: >=22.12](https://img.shields.io/badge/Node.js-%3E%3D22.12%20(24%20recommended)-green.svg)

> [!IMPORTANT]
> **Current snapshot: `0.14.0-dev.1` (development preview, not a formal release)**
>
> This repository is an early public development snapshot. **Signed official installers and production upgrade feeds are not available yet.** Version 1.0 is reserved for the release that completes data protection, permission boundary, interaction, and distribution verification.
>
> Test with a **dedicated Windows test account** and a **disposable project copy**. Do not point this build at legacy data directories or irreplaceable files. Model requests send selected context to third-party providers you configure and may incur API charges. File recovery, session cleanup, and auto-approval paths are still under active verification — keep your own backups and verify changes.

---

Mile90 started as a personal project to learn how to build an AI assistant I actually want to use every day. Over time, I wanted a single window where I can see what changed, why execution stopped, where data went, and take over immediately when needed. This repository tracks the rewritten codebase.

**Project lineage:** The [earlier `jiushililu` repository](https://github.com/Gazer-887/jiushililu) preserves the original commit history and the [v0.13.111 release notes](https://github.com/Gazer-887/jiushililu/releases/tag/v0.13.111). The [first commit from September 2026](https://github.com/Gazer-887/jiushililu/commit/c6cdb2bca6f8c7a84b2abca45ad5fa907d0204b6) and the rewrite started in November 2026 belong to the same product. Both repositories maintain independent commit histories.

## Guiding Principles

- **No product account, local ownership.** No registration, sign-in, or online activation. Sessions, memory, settings, and credentials stay in a local data directory you choose. Local workflows and exports remain usable even if upstream services go away.
- **Glass-box BYOK transparency.** Bring your own API keys. Both desktop and CLI expose the selected protocol, endpoint, account source, cache hit status, and actual command isolation state. Network access is explicit — local storage does not mean every feature runs offline.
- **Observable, interruptible, recoverable.** Permission checks run at the actual execution boundary, backed by a Windows native sandbox and native credential prompt, with built-in escape hatches (one-click browser takeover, global emergency stop, recycle bin deletion, and conflict-checked time travel).
- **Evidence-checked local memory (ACE).** Candidate lessons extracted from task traces must pass failure → edit → same-target re-verification checks before recall. Memory reliability is tested with reproducible offline benchmarks rather than unverified claims.

## What Makes It Different

### 1. One Inline Workbench Instead of Five Apps

A lightweight three-pane layout brings projects & sessions, chat, and the right workbench (file tree, Monaco / Milkdown editor, diffs, ConPTY terminal, isolated `WebContentsView` built-in browser, and read-only code review tab) into one window — sharing the same headless core (**MileCore**) with the `m90` CLI.

### 2. Glass-Box Observability & Four Escape Hatches

- **Context and cost visibility**: Context inspector (toggle injected layers per session), Prompt Cache hit visibility, and local usage tracking separating pay-as-you-go estimates from subscription-included plans (clearly labeled as local estimates, not vendor invoices).
- **One-click privacy / demo mask**: Hide local file paths, session titles, custom endpoint URLs, and cost figures when taking screenshots or recording demos.
- **Four escape hatches**: One-click human takeover in the built-in browser, global emergency stop for desktop control (`Ctrl+Alt+X`, toolbar button, or `Esc` on the floating preview window), recycle bin deletion by default, and conflict-checked time travel before restoring or forking.

### 3. Resilient Execution Harness

- **Multi-protocol BYOK & account pools**: Supports OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini, with multi-instance presets, per-account cooldowns, and route-group automatic fallback / half-open failback on rate limits.
- **Long-task resilience**: In-place SSE stream continuation, stall detection, Prompt Cache prefix preservation with three-tier compaction, automatic disk spill & keyword lookup for outputs over 24K chars, and bounded main-window crash recovery.

### 4. Built for Everyday Developer Flow

- **Read-only `/btw` side conversations**: Ask a tangent question mid-run without polluting the main session context.
- **Live message queueing & steering**: Redirect an active run between tool steps or queue the next prompt instead of aborting and restarting.
- **Clickable file capsules**: `path:line:col` references in responses jump straight to the corresponding line and column in the workbench editor.
- **Zero-call local input suggestions**: Empty-box action hints and inline completions (`Tab` inserts as a draft without sending), with zero remote requests.
- **Cross-session FTS5 full-text search**: Searches messages, reasoning, and tool payloads, auto-expanding collapsed blocks and restoring scroll position on close.
- **First-party public model reference**: `mile90-public-reference` is compiled from public provider API documentation and matches explicitly cataloged models only (unknown models never guess capabilities or reasoning levels via family regexes, and single-vendor official endpoints never fall back to custom-relay matching on protocol mismatch or non-canonical query/path parameters). Provider badges use original monochrome two-letter marks strictly derived from pre-URL raw ASCII DNS and verified regional HTTPS allowlists, while user-chosen icons remain decorative only.

## Core Capabilities

| Area | Current Implementation (`0.14.0-dev.1`) | Source / Docs |
| --- | --- | --- |
| **Desktop + `m90` CLI** | Both Desktop and `m90` share MileCore and SQLite Schema v22. CLI supports interactive sessions, `-p` read-only headless printing, and `--json` NDJSON event streams | [session-service.ts](src/core/session-service.ts) · [src/cli/](src/cli/) |
| **Multi-protocol BYOK & Account Pools** | 4 standard protocols, 8 multi-protocol presets, multi-account pools per provider, monochrome original letter badges, and official-host anti-spoofing checks | [Install & Usage (zh-CN)](docs/install-and-usage.md) · [BrandLogo.tsx](src/renderer/src/components/settings/BrandLogo.tsx) |
| **Local Memory & ACE Review** | `fact` / `playbook` / `episode` across global/project scopes, with causal evidence checks, version conflict guards, and transactional undo for curation | [Architecture (zh-CN)](docs/architecture.md) · [Benchmarks (zh-CN)](docs/benchmarks.md) |
| **Permissions, Sandbox & Vault** | Five permission tiers (`readOnly`, `ask`, `autoEdit`, `smart`, `full`) plus plan mode; Windows native `WRITE_RESTRICTED` token + Job Object sandbox; native credential prompt isolating plaintext | [Security & Privacy (zh-CN)](docs/security-and-privacy.md) |
| **File Recovery & Time Travel** | Choose restore-files-only, fork-only, or both per message; checks conflicts before restoring and reports partial writes honestly | [time-travel.ts](src/core/session/time-travel.ts) |
| **Desktop Control (off by default)** | Background actions first with one-time foreground approval; global emergency stop (`Ctrl+Alt+X`) and `Esc` on floating preview | [Security & Privacy (zh-CN)](docs/security-and-privacy.md) |
| **Official Plugins & Ecosystem** | Ships `voice-input`, `hardware-diagnostics`, `disk-cleanup`, and `sticker-pack`, plus MCP server and project skill extensibility | [plugins/](plugins/) |

> **Note:** Full TUI support, additional operating systems, Office editing, and signed official installers remain in planning and verification.

## Architecture at a Glance

```mermaid
flowchart TD
  R["src/renderer · Workbench (React)"] --> P["src/preload · Desktop Bridge"]
  P -->|IPC| M["src/main · Main Process (Electron)"]
  M --> H["src/host · Host Runtime & IPC Routing"]
  C["src/cli · m90 (Node.js)"] --> H
  H --> K["src/core · MileCore (Sessions, Tools, Permissions & Memory)"]
  K --> DB["SQLite (Schema v22)"]
  H --> PL["plugins/ · Official Plugins"]
  M --> RES["resources/ · Windows Native Helpers"]
  H --> RES
  S["src/shared · Contracts, Presets & i18n"] -.-> R
  S -.-> P
  S -.-> H
  S -.-> K
  S -.-> C
```

When Desktop and `m90` point to the same data directory, they share sessions and memory (writes are coordinated by a runtime lease). Desktop credentials use OS-backed encryption (`safeStorage`), while the headless CLI reads provider keys from environment variables.

## Quick Start

### Prerequisites

- **OS:** Windows x64
- **Node.js:** `>= 22.12.0` (Node.js 24 recommended; used in CI)
- **Package manager:** npm (lockfiles pin the official `https://registry.npmjs.org/` registry)

### Install & Run

```sh
git clone https://github.com/Gazer-887/mile90.git
cd mile90
npm ci
npx install-electron
npm run dev
```

To enable the offline voice input plugin during development (`sherpa-onnx-node` and Windows x64 native binaries), install its locked dependencies separately:

```sh
npm --prefix plugins/voice-input ci
```

Speech models, vocabularies, and VAD assets are not bundled in this repository and must be downloaded separately from the voice panel; recognition then runs offline on-device.

### Running `m90` CLI

After building, invoke `node out/cli/bin.js` (or `m90` once installed). Provide provider keys via environment variables (e.g., `DEEPSEEK_API_KEY`):

```sh
npm run build:cli
node out/cli/bin.js help
node out/cli/bin.js auth status
node out/cli/bin.js -p "Summarize README.md" --cwd .
```

> Without `--cwd`, new CLI sessions default to `default-workspace/` inside the data directory. Always pass `--cwd .` when operating on your current repository.

### Common Commands

| Task | Command |
| --- | --- |
| Start desktop app in dev mode | `npm run dev` |
| Quick checks (encoding / lint / types) | `npm run check:quick` |
| Full engineering gate | `npm run check:full` |
| Build desktop app and CLI | `npm run build` |
| Build CLI only | `npm run build:cli` |
| Build unpacked local directory | `npm run dist:dir` |
| Third-party notices sync check | `node scripts/build/gen-third-party-notices.mjs --check` |
| Packaged desktop artifact license gate | `npm run check:release:artifact` |
| License & clean-repo gate | `node scripts/check-open-source.mjs` |
| Full-repo encoding & EOL check | `node scripts/check-bom.mjs --all` |

### Reproduce Offline ACE Benchmark (no API key needed)

```sh
npm run build && node scripts/eval/ace-reliability-eval.mjs
```

This benchmark runs completely offline with zero model calls and compares no-memory, legacy, and hardened modes on causal attribution, risk injection, and budget pressure. See [docs/benchmarks.md](docs/benchmarks.md) (zh-CN) for denominators and limitations.

## Repository Structure

```text
mile90/
├── src/
│   ├── main/        # Electron main process, windows, and OS integration
│   ├── preload/     # Constrained preload IPC bridge
│   ├── renderer/    # React desktop workbench UI
│   ├── host/        # Host runtime, IPC handlers, data directory, and vault
│   ├── core/        # MileCore (sessions, tools, permissions, time travel, ACE memory)
│   ├── cli/         # m90 CLI entrypoint and output adapters
│   └── shared/      # Shared contracts, provider presets, and zh-CN / en-US i18n
├── plugins/         # Official plugins (voice-input, hardware-diagnostics, disk-cleanup, sticker-pack)
├── resources/       # Windows native helper sources (sandbox, vault prompt, CLI launcher) and icons
├── scripts/         # Build, encoding, open-source audit, eval, and quality gates
├── tests/           # Unit, host, security, renderer, and CLI regression tests
└── docs/            # Architecture, install/usage, security/privacy, and benchmark docs (zh-CN)
```

## Documentation & Governance

*Detailed guides under `docs/` are currently maintained in Simplified Chinese.*

| Area | Links |
| --- | --- |
| **Usage & Troubleshooting** | [Install & Usage](docs/install-and-usage.md) (zh-CN) |
| **Design & Benchmarks** | [Architecture](docs/architecture.md) (zh-CN) · [Offline Benchmarks](docs/benchmarks.md) (zh-CN) |
| **Security** | [Security & Privacy](docs/security-and-privacy.md) (zh-CN) · [Security Policy](SECURITY.md) |
| **Contributing** | [Contributing Guide](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Changelog](CHANGELOG.md) |
| **Licensing** | [LICENSE](LICENSE) · [NOTICE](NOTICE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt) |

## License & Trademarks

Source code in this repository is licensed under the [Apache License, Version 2.0](LICENSE), Copyright 2026 `Gazer-887` (independent individual developer). Licensing follows a layered policy: all 334 production packages in the npm lockfiles and directly vendored sources use Apache-2.0-compatible permissive licenses (zero GPL/AGPL/LGPL/SSPL/UNKNOWN). When building or distributing packaged standard Electron desktop binaries, dynamically linked Chromium `ffmpeg.dll` (`LGPL-2.1-or-later`) is governed as a narrowly scoped, registered runtime exception under [scripts/build/runtime-license-policy.json](scripts/build/runtime-license-policy.json) (never generalized to arbitrary copyleft dependencies) and audited together with `LICENSES.chromium.html`; external LGPL v2.1 corresponding-source and build-script obligations must be fulfilled separately before publishing public Windows binary installers. Offline speech models and VAD assets are not bundled in this repository. See [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) for full component and boundary details.

Third-party model provider, protocol, and product names appear solely for identification and compatibility and do not imply affiliation, sponsorship, or endorsement.

---

*Everything will get better.*

# 2026-12-18 MCP performance candidate

Baseline: 3e2af178ca9e8116a0283f92e56d249400b173b7, main. Candidate working tree was activated on production (~2026-12-18 09:10+08): gateway, nginx `http.inc`, cloud agent release, and jerry-laptop agent. Artifact SHA256 `de11763eb04070b88a7116ed9f4c45dd3a25f0df18b1478a8e7aee95f6b03018`. Identities, credentials, and SQLite data preserved.

## Evidence

Six production trace IDs from the preceding ChatGPT test matched the Nginx performance log. Client/edge/upstream milliseconds: gateway 2989/766/2, 3992/736/1, 2770/1/1; agent 2017/2/2, 2198/2/2, 3586/2/2. These are nested duration measurements, not cross-host clock subtraction. They identify most remaining wait as outside edge request processing, not as proven OpenAI-only latency.

Laptop public health endpoint: reused connection 279–282 ms, five fresh connections 694–713 ms (first warm-run sample 853 ms). Cloud production loopback health: 1.080 ms; TLS via local Nginx with hostname preserved: 28.018 ms. Public hairpin from cloud timed out. No authenticated independent production probe was run: use an operator-provisioned scoped credential, never expose it in logs.

## Changes and operation

- Gateway: compact stable tool snapshot and live tool arrays once per change, while reading current DB snapshot/mode and auth on every request. No cross-client mode or revocation caching. In isolated A/B, same real agent and 500 requests each: gateway P50 0.565 -> 0.270 ms; total 0.907 -> 0.523 ms. Same schema hash and 20,391 response bytes.
- Trace: gateway span, relay span, agent span and parent, request/response bytes, RPC and serialization timing. With RMCP_PERF=1, safe RPC/tool categories appear in Nginx log; no raw arguments/output. Resource samples every 30 s report per-core CPU, RSS, heap, GC, application JSON byte rates; edge bytes are separate from application bytes.
- Probe: legacy, stateless, modern; optional tools/list before each ping pair; cold/warm modes; complete bounded response drain. Trace report supports exact ID filters and per-mode/per-tool distributions.
- Project context: depth 1–4 (default 1), relative include/exclude globs (auto-discovery only), known manifest/source entry selection, explicit paths override discovery filters but not policy, max 24 listed dirs/300 visible entries/600 scanned lines/20 files, byte budget and skip counters. Default discovery excludes common dependency/build/cache directories; no outside-root traversal. Directory listing is per-call, not a persistent index. Existing page ifVersion remains conditional transfer, not a guarantee of avoided disk reads.
- Batch: preserve native read_multiple_files for ordinary full-file reads; use read_files_batch for per-page versions, partial error and budgets; use read_only_batch for typed mixed read-only calls. Do not add a duplicate arbitrary-command batch.
- Same-machine production upstream is 1–2 ms; retain existing persistent loopback WebSocket. No Unix socket migration or protocol replacement without a measured need.

## Commands

```sh
npm run test:perf
npm test
RMCP_BENCH_SCALE=4 RMCP_SOAK_SECONDS=60 npm run bench
RMCP_BENCH_COMMANDER=/path/to/installed/desktop-commander/dist/index.js npm run bench
NGINX_BIN=/usr/sbin/nginx npm run check:proxy
# Use an existing scoped credential injected securely as RMCP_PROBE_TOKEN.
python3 scripts/probe.py https://mcp.powershareev.com --device lighthouse-cloud --mode stateless --tools-list -n 30
python3 scripts/probe.py https://mcp.powershareev.com --device lighthouse-cloud --mode modern --cold -n 30
python3 scripts/trace-report.py --trace-id <32-hex-id> client.jsonl gateway.jsonl edge.jsonl
```

Example project context arguments (select relative files; no Git status by default):

```json
{"root":"/workspace/project","depth":3,"include":["src/**/*.ts","package.json"],"exclude":["**/*.test.ts"],"files":[{"path":"README.md","length":100}],"maxTotalBytes":65536}
```

## Verification

- Laptop Node 25.4.0: full suite 118/118 and perf 19/19 at git submission; earlier 3,320/3,320 mock isolated requests, 0 failures; 60-second short soak passed. Two-hour mixed soak deferred by operator.
- Cloud Node 22.23.5/Nginx 1.24.0: release artifact SHA256 `de11763eb04070b88a7116ed9f4c45dd3a25f0df18b1478a8e7aee95f6b03018`; proxy auth/API isolation/WS/HTTP reuse/redaction and correlated traces verified in staging.
- Real Desktop Commander fixture: 1,050/1,050 benchmark workloads (before final resource/cache patch; affected code revalidated separately), project serial 88.915 ms P50 vs one context 81.841 ms; native full ten-file read 36.419 ms vs versioned batch 68.277 ms (30 samples each, same fixture contents).
- Rollback: previous -> candidate -> previous, previous and candidate agents, shared disposable SQLite and session; passed. Production rollback tarballs retained under `/home/ubuntu/rmcp-backups/20261218-stage3/` (host-local, not in git).
- Post-deploy ChatGPT (operator-reported): pre avg ~2174 ms, post avg ~2401 ms; 9/9 then 12/12 pings OK; mean upstream ~7 ms. **No significant end-to-end latency improvement demonstrated.** Benefits are observability, bounded retrieval, deployment tooling, and internal processing efficiency.
- Deferred: authenticated independent MCP probe baseline, long-duration soak, persistent indexing (P5-04), Wayland desktop authorization follow-up, sing-box lifecycle outside the agent cgroup.

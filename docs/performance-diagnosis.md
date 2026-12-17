# Remote Desktop MCP 延迟诊断与优化总结

本文档汇总 `SelfHostDesktopMCP` 的线上根因定位、P0–P5 代码优化落地、基准对比，以及云端灰度发布与回滚步骤。

---

## 一、生产环境根因定位（基于线上实测数据）

通过对 `lighthouse-sh`（`mcp.powershareev.com`）生产网关 `/home/ubuntu/SelfHostDesktopMCP/remote-mcp.db`（11,052 条审计记录）、`/var/log/nginx/access.log`、`systemd` 日志及 `ss -ti` 的实际排查，定位到数秒延迟的**三个真实根因**：

### 1. 最大瓶颈：`openai-mcp/1.0.0` 每次调用触发 `400 → initialize → 202 → GET 405 → tools/call` 多次跨洋往返

在生产 Nginx 访问日志（2026-12-17）中，`openai-mcp/1.0.0`（ChatGPT）与 `openai-mcp/1.0.0 (Codex)` 的 `/mcp` 请求呈现精确的 **1:1:1** 瀑布模式：

| User-Agent | `POST 400 (114B)` | `POST 200 (308B, initialize)` | `POST 202 (5B, initialized)` | `GET 405 (41B)` |
| --- | ---: | ---: | ---: | ---: |
| `openai-mcp/1.0.0` | 460 | 460 | 460 | 572 |
| `openai-mcp/1.0.0 (Codex)` | 221 | 221 | 221 | 319 |

全天共 **681 次** ChatGPT/Codex 工具调用，**100%** 都在真正执行 `tools/call` 前先触发一次 `POST /mcp → 400 (Missing Mcp-Session-Id)`，随后强制回退到完整握手流程：

1. `POST /mcp`（无 `Mcp-Session-Id`）→ Gateway 返回 `400 Missing Mcp-Session-Id`（浪费第 1 次跨太平洋 RTT）
2. `POST /mcp`（`initialize`）→ `200`，在 SQLite 新建一条 `sessions` 记录（当天新建 692 条，总计已累积 9,201 条；浪费第 2 次 RTT）
3. `POST /mcp`（`notifications/initialized`）→ `202`（浪费第 3 次 RTT）
4. `GET /mcp`（SSE 探测，常从另一出口 IP 发起并重试）→ `405`
5. `POST /mcp`（实际 `tools/call`，常由另一 OpenAI 出口 IP `134.33.102.x` 新建 TCP+TLS 连接）→ `200`

生产实测：`initialize` 到 `tools/call` 到达网关本身间隔约 **878–1,084 ms**（加上前置 400 往返总计 **1.5–3+ 秒**），而网关内部执行 `read_file` / `start_process` 仅耗时 **14–41 ms**。

### 2. 历史笔记本链路抖动：本地代理（`tun0`）绕行公网

生产 `audit_logs` 按天统计 `jerry-laptop` 的 `read_file` 耗时：

- **2026-12-06 至 2026-12-13**：最小耗时 **331–450 ms**（均值 397–2,279 ms），WebSocket 经本地代理绕行境外再回到上海服务器。
- **2026-12-17**：直连上海网关，最小耗时降至 **14 ms**（均值 **17.5 ms**）；`ss -ti` 实测 `223.167.175.161 ↔ 115.159.35.44` TCP RTT 为 **7.8 ms**。
- 云端 Agent（`lighthouse-cloud`）已确认直连 `ws://127.0.0.1:8765/device`（`ss -ti` RTT 0.03–2.3 ms），不绕公网；`read_file` 7 日 P50 为 **27 ms**，`get_file_info` P50 为 **5 ms**。

### 3. Nginx 上游短连接 & SQLite 逐行 `fsync`

- 线上 `/etc/nginx/conf.d/mcp-powershareev.conf` 仅配置了单一 `location /` 且使用 `Connection $connection_upgrade`（非 WebSocket 请求映射为 `close`），禁用了 Nginx ↔ Gateway 的 HTTP Keep-Alive 复用，且缺少 `$request_time` / `$upstream_response_time` 性能日志。
- `gateway/db.js` 虽启用了 WAL 模式，但未设置 `PRAGMA synchronous = NORMAL`，导致每次 `audit_logs` 写入都同步 `fsync`，单次 `audit_ms` P50 约 **0.85 ms**、P99 峰值达 **40.9 ms**；同时 `client_tokens(token_hash)` 缺少索引，且 `oauth.verifyAccess()` 每次请求重新 `db.prepare()` 并重复计算 `sha256`。

---

## 二、已落地的代码优化（P0–P5）

| 阶段 | 文件 | 改动内容 |
| --- | --- | --- |
| **P0 全链路可观测性** | `gateway/performance.js`、`gateway/server.js`、`agent/agent.js`、`scripts/probe.py`、`scripts/trace-report.py` | `RMCP_PERF=1` 结构化耗时日志（`auth_ms` / `body_ms` / `session_ms` / `relay_ms` / `agent_ms` / `backend_ms` / `audit_ms`）、`X-Request-ID` 跨层关联、成功/失败统一记录 `request_id`、Event Loop 延迟监控（`monitorEventLoopDelay`）、`gateway_ping` 与 `agent_ping` 诊断工具。 |
| **P1 协议与代理优化** | `gateway/server.js`、`deploy/nginx/http.inc`、`deploy/nginx/routes.inc`、`scripts/check-proxy.js` | **支持已认证的无状态 Streamable HTTP `POST /mcp`**（无 `Mcp-Session-Id` 时直接以客户端上下文执行，消除 OpenAI 每次调用的 `400 → initialize → 202 → GET 405` 多往返瀑布；带无效 `Mcp-Session-Id` 仍按规范返回 `404`；未认证仍返回 `401`；并发无状态请求同 `id` 不冲突）；显式返回 `Content-Length` 消除 chunked 封装；拆分 `location = /mcp` 与 `location = /device`；启用 `upstream rmcp_backend` `keepalive 32; keepalive_timeout 60s` 并匹配 Node `keepAliveTimeout = 65_000` / `headersTimeout = 66_000`；新增 `rmcp_timing` 日志格式。 |
| **P2 Gateway 热路径** | `gateway/db.js`、`gateway/oauth.js`、`gateway/server.js`、`gateway/relay.js` | 启用 `PRAGMA synchronous = NORMAL` 与 `PRAGMA busy_timeout = 5000`；新增 `idx_client_tokens_hash` 与 `idx_audit_logs_client_ts` 索引；缓存 Gateway 与 OAuth 热点 Prepared Statement、消除 `sha256` 重复计算；`sessions.last_seen` 与 `devices.last_seen` 30 秒节流合并写入并每小时清理 30 天过期会话；`relayTo` 增加连接状态检查、队列上限（64 / 4 MiB 背压）、按工具分类超时与 `notifications/cancelled` / HTTP 断开取消传播。 |
| **P3/P4 批量读取与大图优化** | `agent/batch.js`、`agent/agent.js`、`gateway/server.js` | 新增 `read_files_batch`、`read_only_batch`、`read_project_context`（支持按行分页、SHA-256 `ifVersion` 条件读取、总字节预算、4 并发上限、逐文件设备策略与 Desktop Commander 目录限制双重校验、受信任仓库才允许 `gitStatus`）；`desktop_screenshot` 在 Agent→Gateway 之间仅传单份图像数据。 |
| **P5 测试与演练** | `test/performance/*.test.js`、`scripts/benchmark.js`、`scripts/check-commander.js`、`scripts/check-rollback.js` | 自动化回归共 **107/107** 通过；真实 Desktop Commander 越权/软链/批量测试通过；Nginx 独立实例配置、复用与关联校验通过；新旧 Gateway/Agent 双向兼容及回滚演练通过。 |

---

## 三、本地基准对比（单位：ms）

### 真实 Desktop Commander (`installed-stdio`, Node v25.4.0)

| 场景 | 基线 P50 | P0–P4 初始优化 P50 | 当前版本 P50（含 WAL NORMAL + Content-Length + 索引） | 关键观察 |
| --- | ---: | ---: | ---: | --- |
| `devices_list` (n=100) | 2.649 | 1.715 | **0.819** | `gateway_ms` 0.343 ms，`audit_ms` 0.834 → **0.036 ms**（-95.7%） |
| `gateway_ping` (n=100) | — | 1.248 | **0.453** | `gateway_ms` 0.187 ms，`audit_ms` **0.026 ms** |
| `agent_ping` (n=100) | — | 1.464 | **0.570** | `relay_ms` **0.128 ms**，`audit_ms` **0.027 ms** |
| `small` (`read_file`, n=100) | 7.379 | 7.120 | 8.264 | 92% 耗时在 Desktop Commander 自身 `backend_ms`（6.75 ms） |
| `command` (`start_process`, n=100) | 8.662 | 8.764 | 10.244 | 89% 耗时在 `backend_ms`（8.62 ms） |
| `batch10` `audit_ms` P99 | — | 40.915 | **0.097** | 彻底消除 WAL `FULL` 模式下的 `fsync` 尾延迟毛刺 |

### 模拟后端并发 (`mock`, 10 并发 × 100 次)

| 指标 | P0–P4 初始优化 | 当前版本 | 变化 |
| --- | ---: | ---: | --- |
| `concurrent` 总耗时 P50 | 8.505 ms | **2.623 ms** | **-69.2%** |
| `concurrent` `gateway_ms` P50 | 3.684 ms | **0.460 ms** | **-87.5%** |
| `concurrent` 吞吐 | 84 KiB/s | **239 KiB/s** | **2.85×** |

### 跨公网收益预期

- **单次 ChatGPT / Codex 调用**：支持无状态 `POST /mcp` 后，消除每次调用前置的 `400` + `initialize` + `202` + `GET 405` 握手，预计将单次工具调用的外部协议等待从 **2–3+ 秒** 降至 **1 次跨洋往返**。
- **多文件读取**：配合 `read_files_batch` / `read_project_context`，线上实测读取 3 个文件已从串行 8.63 秒降至 2.23 秒；读取 10–20 个文件时可减少 **90%+** 固定往返开销。

---

## 四、云端灰度发布与回滚清单（尚未触碰线上运行服务）

> 当前线上仍运行旧版：
> - Gateway：`/home/ubuntu/SelfHostDesktopMCP`（commit `0d67f39` + 本地 `mcp-apps` 补丁，未开启 `RMCP_PERF`）
> - Cloud Agent：`/opt/remote-mcp-cloud/agent-release`（Oct 7 版本）
> - Nginx：`/etc/nginx/conf.d/mcp-powershareev.conf`（旧单 `location /` 配置）

建议按以下顺序分步灰度，每步可独立回滚：

1. **备份线上状态**
   - 备份 `/home/ubuntu/SelfHostDesktopMCP/remote-mcp.db`（`sqlite3 ... ".backup ..."`）与 `/etc/nginx/conf.d/mcp-powershareev.conf`。
2. **阶段一：仅升级 Nginx（零代码风险）**
   - 在 `/etc/nginx/nginx.conf` 的 `http {}` 引入 `deploy/nginx/http.inc`（提供 `upstream rmcp_backend` 与 `rmcp_timing` 日志格式）。
   - 在 `/etc/nginx/conf.d/mcp-powershareev.conf` 的 `443` server 块中引入 `deploy/nginx/routes.inc`（拆分 `location = /mcp` 与 `location = /device`，保留原有 `location /` 兜底，并可按需启用 `http2` 与 `ssl_session_cache shared:SSL:10m;`）。
   - 执行 `sudo nginx -t && sudo systemctl reload nginx`。
3. **阶段二：升级 Gateway（兼容现有云端与笔记本旧版 Agent）**
   - 部署新版 `gateway/`，在 `~/.config/systemd/user/remote-mcp-gateway.service` 中增加 `Environment=RMCP_PERF=1` 并重启。
   - 验证 `/var/log/nginx/mcp-perf.log`：确认 `openai-mcp/1.0.0` 的 `POST /mcp 400` 归零、`connection_requests > 1`，并使用 `scripts/probe.py` + `scripts/trace-report.py` 核对跨层耗时。
4. **阶段三：升级 Cloud Agent 与笔记本 Agent**
   - 更新 `/opt/remote-mcp-cloud/agent-release` 与笔记本工作区后重启各自服务，上线 `agent_ping` 与 `read_files_batch` / `read_only_batch` / `read_project_context`。
5. **回滚方式**
   - 已通过 `scripts/check-rollback.js` 验证：新旧版本共用同一 SQLite 数据库与会话表，切回旧版代码并重启服务即可无损回滚。

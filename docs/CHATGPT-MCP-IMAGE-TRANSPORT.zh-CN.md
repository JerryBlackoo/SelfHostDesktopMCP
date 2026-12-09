# ChatGPT 与远程 MCP：截图、附件、沙箱隔离和 MCP Apps 的实现原理

> 工程调研与故障记录 · 2026-12-05  
> 依据实际 ChatGPT 对话、远程桌面测试、PR #1 的阶段性实现及公开协议文档整理。本文是技术问答纪要，不是逐字聊天记录。仓库公开，因此不附真实桌面、私人对话、凭证、设备标识或生产地址。

## 1. 核心结论

**MCP 能返回图片，不代表 ChatGPT 会将图片注册为原生聊天附件。模型能看见图片，也不代表 Python 能直接读取图片原始字节。**

这里涉及两类独立限制：

1. **跨运行环境的数据交接**：MCP 客户端、模型推理、Python 计算容器、应用组件和文件/消息管理具有不同的接口及权限边界。本次普通对话未找到将任意 MCP 返回的二进制对象直接交给 Python 或原生附件管理器的接口。
2. **工具输出与模型生成的长度限制**：即使尝试将原始字节编码为 Base64 文本并通过模型上下文转交 Python，长结果也可能在进入模型前被截断。高清截图实测已经出现这一情况。即使没有截断，模型重新生成长随机字符串也不等同于程序的无损复制。

正确做法是让程序传输数据，让模型负责决策。需要直接展示远程截图时，优先使用 MCP Apps 的 HTML 组件及宿主通信接口；需要原始文件时，采用明确授权的文件交接或临时下载机制。

**证据边界**：分布式、沙箱隔离是解释已观察到接口行为的合理体系结构模型，不是 OpenAI 私有部署拓扑的披露。不能据此断言所有工具一定在不同物理机器上、结果调用后必然销毁、后端没有缓存，或所有 ChatGPT 产品均不能进行跨工具文件传输。

## 2. 对话问题索引（按讨论演进整理）

| 用户询问/验证目标 | 结论 |
| --- | --- |
| 截取本地电脑屏幕，作为附件发到当前对话 | MCP 能返回图像；原生消息附件是不同的宿主功能。 |
| Dot 能发送附件，普通对话能否照做？ | Dot 的文件处理和消息能力与普通对话的可用接口可能不同；不能由 Dot 的一次成功推导普通对话也有同一接口。 |
| 为什么截图模糊，模型看到了却不能直接展示？ | 模型视觉输入、原始文件和客户端渲染是三个层次；原图分辨率与显示尺寸也不同。 |
| 为什么建议开发 Remote Desktop MCP 和 iframe？ | MCP Apps 提供独立 UI 数据通道，不要求模型重新生成图像字节。 |
| UI 组件能提供 URL 吗？ | ui:// 是 HTML 资源标识；HTTPS URL 或 data URL 则是图片数据来源，两者不同。 |
| 为什么 Wiki 图片能引用，用户上传图片能显示，而 MCP 图片不同？ | 网络图片、聊天上传文件和 MCP 工具输出的资源引用及授权方式不同，不能直接互换。 |
| 多模态收到的是数据流还是原始文件？ | MCP 协议可以传递完整 Base64；视觉输入经过模型处理后不保证能逆向还原原文件。 |
| 为什么不能直接把远端文件上传进 ChatGPT 文件库？ | 文件保存、注册、消息附加是不同的操作；远端文件路径不是聊天容器路径，不能直接跨环境引用。 |
| 能否启动另一个 Python 进程，把文件保存下来？ | 可以执行 Python，但本次没有可直接读取先前 MCP 原始对象的 Python 接口。 |
| 为什么不能把 MCP 输出复制到上下文，再交给 Python？ | 小数据确实可行；高清数据遇到长度限制，且模型复制不是 memcpy。 |
| 工具信息调用一次后是否不保存？ | 不知道宿主是否缓存；数据存在不代表其他工具有权限读取。 |
| iframe 能不断调用 MCP 吗？ | 支持的宿主可转发组件发出的工具调用；组件可更新同一 DOM，不必每次让模型推理。 |
| MCP Apps 返回的是图片、附件、静态图还是视频？ | 单次调用通常返回一帧；HTML 是独立资源；反复请求可形成动态画面，但不是视频流，也不是原生附件。 |
| 为什么 ChatGPT 将 Python、MCP、其他工具拆开？ | 按需分配、安全边界、独立扩容和故障隔离是合理工程动机；真实内部决策未知。 |
| 分布式环境如何聚合信息？ | 调度器关联调用与结果，通过结构化消息、资源引用、受控数据通道组织后续任务。 |
| 为什么不为每个用户分配类似 Dot 的环境？ | 即时会话和持续工作环境的生命周期、资源需求不同；具体实例及资源分配策略未公开。 |
| 最小例子能否证明 Base64 可传给 Python？ | 77 字节 PNG 的实验成功，说明不存在原理上的障碍。 |
| 高清原图也能否用同一方式恢复？ | 2880×1800 PNG 的完整编码在工具端存在，但文本输出被截断，未能恢复整张原图。 |
| 新版 MCP 截图卡为何不能放大？ | HTML img 不会自动继承 ChatGPT 原生图像查看器的手势；组件要实现缩放、平移及必要的宿主显示模式。 |
| 全面测试、为什么出现空白卡/多个错误框？ | 实际截图、文件、终端和搜索大多正常；额外 UI 挂载、旧元数据、组件生命周期等仍需单独验证。 |
| 为什么刷新后只有 1800×1125？ | 普通预览刷新采用较低分辨率 JPEG；初始高清 PNG 与下载路径可以使用不同参数。 |

## 3. MCP 协议和图片返回值

网关本身的链路（本项目）：

```text
MCP Client -- HTTPS /mcp --> Gateway <-- outbound WSS /device -- Desktop Agent
                                                               |
                                                               +--> Local MCP Server / OS
```

以 tools/call 为例（简化 JSON-RPC 请求）：

```json
{
  "jsonrpc": "2.0",
  "id": 101,
  "method": "tools/call",
  "params": {
    "name": "desktop_screenshot",
    "arguments": {
      "device_id": "example-device",
      "format": "png",
      "max_width": 2880
    }
  }
}
```

一种普通工具返回结果：

```json
{
  "jsonrpc": "2.0",
  "id": 101,
  "result": {
    "content": [
      {"type": "text", "text": "Screenshot captured"},
      {"type": "image", "mimeType": "image/png", "data": "iVBORw0KGgo..."}
    ],
    "structuredContent": {
      "status": "ok",
      "width": 2880,
      "height": 1800,
      "frame_id": "example-frame"
    },
    "isError": false
  }
}
```

data 中的省略号仅用于示意，不是有效 PNG。MCP 的 content 可承载文本、图像、音频和资源等；structuredContent 表达结构化结果。Base64 是可逆编码，不是有损图片压缩；N 字节的编码长度为 4×ceil(N/3)。模型是否收到该字段的完整文字，以及宿主是否注册文件，是另外的问题。

## 4. 为什么不能简单地用 Python 还原并添加附件？

概念上的边界如下（不代表 ChatGPT 实际进程拓扑）：

```mermaid
flowchart TD
    A[远程 MCP Server] --> B[宿主接收工具结果]
    B --> C[模型上下文 / 视觉输入]
    C --> D[模型发起 Python 调用]
    D --> E[独立计算环境]
    E --> F[计算环境生成文件]
    F --> G[宿主文件引用 / 展示]
    B -. 需要明确的数据交接接口 .-> E
    B -. 需要明确的附件注册接口 .-> G
```

将 MCP 结果作为参数交给 Python 并非技术上不可能，但必须有可靠的传递机制：

- 同一个程序可以直接读取 result 对象、解码、写文件。
- 不同执行环境不能默认共享变量、地址空间、文件系统或凭证。
- 模型看到的视觉输入或文本不等于可以任意访问底层缓冲区。
- 后端即使缓存了原始结果，仍需提供对象引用、读取权限与接口。
- Python 写入文件后，是否能成为原生聊天附件，还取决于消息/文件宿主开放的功能。

操作系统类比：进程 A 的文件描述符编号不能直接在进程 B 使用；需要受控的 IPC 或文件描述符传递。分布式系统则可以用对象存储和经过授权的资源 ID 实现类似的数据交接。

## 5. 两次真实传输实验

### 5.1 小 PNG：77 字节，无损传递成功

远端 Python 生成 2×2 RGB PNG，四个像素依次为红、绿、蓝、黄。MCP 文本输出：

```text
bytes: 77
base64: iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=
sha256: 886eca293713dd0dc77ee8c492c64e81359f6e0286b79d5f6df20c506466d1e2
```

随后在聊天的 Python 计算环境使用同一段字符串：

```python
import base64
import hashlib
from pathlib import Path

data = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII="
raw = base64.b64decode(data, validate=True)
assert len(raw) == 77
assert hashlib.sha256(raw).hexdigest() == (
    "886eca293713dd0dc77ee8c492c64e81359f6e0286b79d5f6df20c506466d1e2"
)
Path("mcp-transfer-test.png").write_bytes(raw)
```

实测记录：生成原始图与放大版，报告 SHA-256 一致。该例可独立复现，不含私人数据。

### 5.2 高清 PNG：工具结果输出截断

同一天北京时间 10:05 的真实桌面测试：

| 项目 | 结果 |
| --- | --- |
| 分辨率 | 2880×1800 |
| 编码长度（工具端测量） | 328,064 字符 |
| 原始 PNG 大小 | 约 240 KiB |
| 模型可见输出 | 出现中段省略标记 |
| 截断提示 | …72057 tokens truncated… |
| PNG 文件头 | 可见前缀能够识别 IHDR 分辨率 |
| 完整文件恢复 | 未成功，缺失中间数据 |

直接输出完整 Base64 的调用在工具侧测得长度为 328,064，但返回给模型的文本中间出现上述截断提示。即使前缀和后缀均完整，缺失部分也无法通过正常 Base64 解码凭空恢复。该数字仅是本次输出被截断的观测值，不是 ChatGPT 全局固定上下文上限。

这次不能声称完整高清 PNG 已写入 Python，也不能声称完成 SHA-256 校验。之后另一次 2880×1800 截图的编码为 919,760 字符（689,820 字节），说明压缩大小随桌面内容变化。

可以探索分块实验：固定同一张原图，按 offset/length 获取各块，验证每块长度和哈希，拼接后验证完整 SHA-256。但若每块都由模型重新抄写，仍然存在开销和错误概率。328,064 字符按 4096 字符分块约 81 块。本次没有实际完成高清分块传输；不推荐作为生产架构。

### 5.3 为什么 Base64 文本被截断，模型仍能看见整张图片？（2026-12-06 补充）

用户进一步提出：MCP 在网络上返回的不是一个直接展示的图片文件，而是 Base64 字符串，为什么 GPT 仍然能看见图片？原因是**传输格式、宿主处理方式和模型输入表示是不同层次**。

MCP 的图像内容不仅有 data 字符串，还具有类型标记 type: image 和 mimeType: image/png。支持多模态输入的宿主可以识别该内容，将 Base64 解码为图片，并以视觉输入交给模型；这不要求模型先读取完整 Base64 文本，再自己解码图像。

```mermaid
flowchart TD
    A["MCP 返回 image 类型：Base64 + MIME"] --> B["宿主 / 工具结果接收层"]
    B --> C["图像处理：Base64 解码、图像解码、视觉预处理"]
    C --> D["模型的多模态上下文：视觉输入"]
    B --> E["文本输出：工具状态、参数、结构化结果"]
    E --> F["超过文本输出预算时截断"]
    F --> G["模型的文本上下文"]
    B -. "需要另外开放的数据交接接口" .-> H["Python 文件环境 / 原生聊天附件"]
```

这个图展示的是根据实验与公开多模态接口抽象的处理机制，不是 OpenAI 私有进程拓扑的确认。

需要特别区分：

| 数据 | 模型可获得的形式 | 能否直接重建原始 PNG 文件 |
| --- | --- | --- |
| 工具状态、分辨率、调用结果 | 文本或结构化信息 | 否 |
| Base64 字符串的文本输出 | 完整文本或受到输出预算限制的片段 | 仅在完整且无损复制时可以 |
| 图像输入 | 经视觉预处理的多模态信息 | 不保证能逆向恢复原始文件字节 |
| 原始 PNG 文件对象 | 需要宿主提供可访问的文件或对象引用 | 有权限读取完整字节时可以 |

**对“图片不在上下文里”的精确修正**：图片的视觉信息可以进入模型的多模态上下文；不一定进入的是图片的原始 PNG 字节或完整 Base64 文本。截断的是本次主动输出的长文本，不代表所有 MCP 信息都会被截断，也不代表图片在视觉通道中被截成前后两部分。视觉处理可能缩放或分块，因此“看见完整画面”不意味着原始分辨率、像素或文件编码均无损保留。宿主是否持久保存原始图片及其保存位置也未得到确认。

本次实测能够同时观察到完整画面的视觉输入、工具执行端测量的完整 Base64 长度，以及模型可见文本中的截断提示。这三者并不矛盾：工具端拥有完整数据，不等于模型拥有可任意读取的原始文件对象。若需要原图交给 Python 或聊天附件系统，应使用受控的对象引用、文件交接接口或 MCP Apps 的独立组件数据通道，而不是要求模型从视觉输入重新生成 Base64。

## 6. MCP Apps 如何绕开这条限制？

MCP Apps 在工具描述中绑定 UI 资源，宿主能够读取 HTML 并在受限的 iframe 中运行。

```json
{
  "name": "show_desktop_screenshot",
  "description": "Display the current desktop in a screenshot viewer",
  "_meta": {
    "ui": {
      "resourceUri": "ui://remote-desktop/viewer.html"
    }
  }
}
```

宿主通过 resources/read 读取对应的 UI resource（MIME: text/html;profile=mcp-app）。HTML 与截图数据是独立资源。

```mermaid
sequenceDiagram
    participant G as 模型
    participant H as ChatGPT Host
    participant M as MCP Gateway
    participant D as Desktop Agent
    participant V as iframe
    G->>H: 请求展示截图
    H->>M: tools/call
    M->>D: 截图
    D-->>M: PNG/JPEG
    M-->>H: 工具结果
    H->>M: resources/read（可预取或缓存）
    M-->>H: HTML
    H->>V: 加载 UI、初始化通信
    H-->>V: tool-result
    V->>V: 解码并渲染图片
    V->>H: 用户点击刷新 / tools/call
    H->>M: desktop_viewer_refresh
    M->>D: 新截图
    D-->>M: 新帧
    M-->>H: 新工具结果
    H-->>V: 返回新帧
    V->>V: 更新同一个 img 元素
```

这是协议层的简化时序，宿主可预取 UI 资源或以不同顺序执行，具体实现以公开协议为准。

在 ChatGPT Apps 的公开接口中，content 和 structuredContent 可传给模型和组件；工具结果中的 _meta 用于组件专有数据。推荐查看工具只把图像放在组件专用字段，不将同一 Base64 同时复制三遍。

```json
{
  "content": [{"type": "text", "text": "Screenshot captured"}],
  "structuredContent": {
    "status": "ok",
    "width": 2880,
    "height": 1800,
    "frame_id": "example-frame"
  },
  "_meta": {
    "screenshot": {
      "mimeType": "image/png",
      "data": "iVBORw0KGgo..."
    }
  }
}
```

组件渲染原理（示意，省略实际初始化、异常处理和校验）：

```javascript
import { App } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "Desktop Viewer", version: "1.0.0" });

function render(result) {
  const shot = result._meta?.screenshot;
  if (!shot?.data) return;
  if (!["image/png", "image/jpeg"].includes(shot.mimeType)) return;
  document.querySelector("#screen").src =
    "data:" + shot.mimeType + ";base64," + shot.data;
}

app.ontoolresult = render;
await app.connect();

document.querySelector("#refresh").onclick = async () => {
  const result = await app.callServerTool({
    name: "desktop_viewer_refresh",
    arguments: { device_id: "example-device" }
  });
  render(result);
};
```

UI 资源 URI（ui://）标识 HTML；data URL 包含实际图像数据；HTTPS URL 指向可由网络获取的资源。三者不能混为一谈。组件中的 img 由浏览器解码，不需要把 Base64 输出到模型上下文。

单次调用通常只返回一个静态帧。连续刷新是多个独立帧依次更新，并非 PNG 自身动态变化；若以后增加连续画面，应按需实现背压、超时、可见性及生命周期控制，不能预设宿主支持无限工具调用或高帧率。

## 7. 截图、分析、刷新与附件导出的职责划分

| 工具/功能 | 模型接收 | UI 绑定 | 意图 |
| --- | --- | --- | --- |
| desktop_screenshot | 图像 content + 简洁状态 | 无（推荐） | 模型分析桌面 |
| show_desktop_screenshot | 简洁状态 | 有 | 用户查看桌面 |
| desktop_viewer_refresh | 尽量只给组件 | 无独立资源绑定；app 可见 | 更新现有组件 |
| preview_screenshot | 固定无隐私测试图或状态 | 仅在明确需要测试 UI 时绑定 | 诊断渲染 |
| desktop_display_info 等普通工具 | 业务数据 | 无 | 不创建截图卡 |

这里描述的是目标设计及后续验证过的工具分离方向；旧版本同时使用 target: model/ui/both，历史工具描述不能视为当前部署元数据。

三种文件交接思路：

- **MCP Apps 内渲染（已真实显示）**：组件从工具结果直接接收 Base64，HTML 中渲染。不生成原生聊天附件。
- **私有 HTTPS 下载（Chromium 测试通过）**：通过短期、一次性凭证在浏览器下载 PNG；避免公开图床或长期公开链接。网关只在必要时保留截图，过期清理，不记录图片字节或凭证。
- **宿主文件 API/跨工具对象存储（条件性方案）**：公开文档描述了可选的 uploadFile、selectFiles 和 getFileDownloadUrl 等接口。必须检测能力并遵循用户选择及授权要求；不能从能够保存文件到文件库推断可以自动附加原生消息。另可评估具备正式文件下载接口的运行环境；访问私有 URL 必须经授权。

不要把任意外部 URL、MCP resource_link、文件 ID、HTML 中的 File 对象或 ChatGPT 原生附件视为可相互替换的标识。

## 8. 分布式架构启示

即时问答不一定需要常驻完整工作环境；GPU 推理、CPU 计算、网络 I/O、文件存储等可按需调度。安全隔离有助于限制任意代码的访问范围，服务拆分可以支持独立扩容、故障恢复和权限审计。持久 Agent 则需要更长期的任务状态和工作环境。这是一般系统设计推断，不是对 ChatGPT 或 Dot 物理部署、资源占用、缓存策略的确认。

自建 Agent Runtime 可以设计 ArtifactManager：

```text
工具结果 -> 校验并写入受控对象存储 -> artifact_id
                                            |
           +--------------------------------+------------------+
           |                                |                  |
       模型决策                         Python 读取         UI 渲染
       只读元数据                       授权访问原字节       授权访问原字节
```

对象元数据建议包含 owner/tenant、scope、mime_type、size、sha256、created_at、expires_at 等。资源访问需要鉴权、会话隔离、生命周期回收、审计和数据最小化。不要把工具原始数据全塞进模型上下文，也不要因存在共享存储而破坏安全边界。

## 9. 真实 UI 演进、故障记录与回归结果

- 初期：模型可以分析桌面图，Android 显示灰色空白容器。旧代码存在 HTML 模板与 JS DOM 绑定不匹配的问题，可能在初始化前抛出异常。
- 后续：Android 截图确认真实桌面已显示，证明 MCP Apps 图像渲染可行；点击放大尚需自行实现。
- 精简版：仅保留放大/缩回、刷新和下载原图；捏合和拖动不发送远程输入；删除内嵌控制、连续刷新及全屏按钮。独立 Chromium 测试通过放大、捏合、缩回和浏览器下载。
- 在 PR #1 阶段性提交 5318b6a 的独立 worktree 中重新运行 npm test，83 项通过、0 失败、0 跳过（约 14.64 秒）。不是当前任意后续提交的测试证明。
- 另一轮真实设备测试验证了文件读写、追加、编辑、移动、搜索、PDF、Python REPL、临时进程终止、设备管理等。窗口聚焦返回 capture timed out，随后停止键鼠测试并恢复原有禁用状态、清理临时对象。不能据此宣称所有键鼠功能已实测。
- 之后新版模型截图和用户查看截图已拆分。一次全面测试依次调用 preview_screenshot（480×270 固定图）、desktop_screenshot（1280×800 模型图）、show_desktop_screenshot（1800×1125 用户图）；Android 在回复末尾出现两个“出了点问题”及一个正常截图卡。最后一张分辨率与最后一次调用吻合，前两个区域与具体工具的对应关系仍未取得客户端日志证实。
- 发现旧版本某些 both 模式会在 content、structuredContent.image_data_url 和 _meta.screenshot 中重复放置相同图像。减少复制是独立的性能优化，不代表已定位上述错误框根因。
- 某阶段源码中普通刷新采用 1800 宽 JPEG；下载原图会重新获取 PNG，未必是当前显示的同一帧。若产品承诺“当前帧原图”，应以 frame_id 关联缓存，或明确按钮会重新截图。

### 9.1 重复内联框排查矩阵

| 单独执行的操作 | 期望宿主表现 |
| --- | --- |
| 仅调用 show_desktop_screenshot 一次 | 恰好一张正常截图卡 |
| 仅调用 desktop_screenshot | 模型能识图，不出现截图卡 |
| 仅调用 display_info 或普通 shell/file 工具 | 无截图卡 |
| 点击现有卡刷新 | 更新当前卡，不生成新卡 |
| 下载原图 | 打开授权下载路径，不生成额外卡 |
| 回复结束、切换聊天再回来 | 状态可恢复，无空白卡、无意外重挂载 |

建议记录实际部署版本、tools/list 和 resources/read 元数据、每个工具的请求 ID/错误码，以及客户端可取得的组件会话 ID、挂载/销毁/初始化时间。验证标准是用户实际看到的 UI，不是工具执行成功。检查 _meta.ui.resourceUri、旧兼容字段 openai/outputTemplate、ui/resourceUri 是否残留在非展示工具；核对 URI 版本、旧宿主缓存与双协议兼容逻辑。组件状态恢复可评估宿主支持的 widgetState 接口，勿在状态或日志中无界保存大图。Android/Web/iOS 应分别验证。

## 10. 公开参考资料

- [OpenAI：Build an MCP server](https://developers.openai.com/plugins/build/mcp-server)
- [OpenAI：Add UI to your MCP server](https://developers.openai.com/plugins/build/chatgpt-ui)
- [OpenAI：Plugins reference（工具结果、组件状态及文件 API）](https://developers.openai.com/plugins/reference)
- [OpenAI：Code Interpreter 容器与 file_ids](https://developers.openai.com/api/docs/guides/tools-code-interpreter)
- [MCP Apps：Overview](https://apps.extensions.modelcontextprotocol.io/api/documents/overview.html)
- [MCP Apps：App SDK](https://apps.extensions.modelcontextprotocol.io/api/classes/app.App.html)
- [MCP Python SDK：Media](https://py.sdk.modelcontextprotocol.io/servers/media/)
- [本仓库 PR #1](https://github.com/JerryBlackoo/SelfHostDesktopMCP/pull/1)

**最终工程原则：控制流经过模型，原始数据流尽量不经过模型。** 沙箱隔离不等于不能共享数据；应通过明确授权的接口、文件引用、组件数据通道或对象存储进行共享，而不是让语言模型重新输出整张图片的编码。

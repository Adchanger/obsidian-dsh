# obsidian-dsh

Obsidian 桌面端插件，用本机 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）作为唯一 AI 内核，替代第三方 copilot 插件。

插件通过 **ACP（Agent Client Protocol）over stdio** 驱动一个 `dsh --profile acp` 子进程，并把 vault 根目录作为 agent 的工作目录，因此 dsh 自带的 `read` / `write` / `edit` / `grep` / `glob` 工具可以直接作用于你的笔记。

![对话面板](assets/panel.png)

## 能力

- 右侧对话面板：鲸鱼图标、可选择和复制文字、流式输出、思考过程折叠、按实际顺序排列的工具调用卡片（含完整参数和结果）、停止与重试
- 版本 diff：编辑/写入类工具会把 `old_string` / `new_string`（或 ACP 自带的 diff 内容）渲染成行级 `+`/`−` 视图，卡片标题显示 `+N −M` 统计；参数仍在「参数」中完整可见
- 图片输入：在输入框直接粘贴或拖入截图，图片自动存为 vault 附件并插入 `![[...]]`；发送时若 dsh 在 `initialize` 中声明了 `promptCapabilities.image`，图片以 ACP `image` 块内联发送，否则退化为图片路径提示交给文件读取工具
- 运行状态：显示准备、等待模型、思考、执行工具、等待确认、保存及结束状态，附已耗时和无新输出时长。超时按连续无输出计时，不按整轮总时长截断；内核断开会立即报错，停止及保存操作也有等待上限
- 上下文用量：显示 dsh 测量的已用／最长上下文、比例与剩余量；展开查看模型、提供方、最近一次调用的输入／输出／缓存／思考 token、测量基准，以及 ACP 返回的费用（如有）
- 实时生成：通过随插件部署的桥接模块订阅 dsh 原生 `agent/assistant-stream`，在 ACP 全文通知到达前显示正文、思考与工具参数；同一回答的后续 ACP 全文会去重
- 可管理的上下文：当前文件默认附带，支持文件增删、实时选区预览，以及 `[[笔记]]` 显式引用
- vault 关键词检索：直接复用 dsh 内置 `grep` / `glob`，不建向量索引（`/search 关键词`）
- 一键处理：总结、改写、润色、翻译、扩写、解释；结果可插入光标、替换选区或写入新笔记
- agent 自主编辑：写入/执行前弹窗审批；`.obsidian` 与 `.git` 永久拒写
- 会话持久：从 harness 读取真实历史，恢复正文、思考和工具结果；继续提问时恢复同一会话
- 诊断面板：可执行来源、dsh/Node/协议版本、stderr 日志

## 安装

### 方式一：下载打包产物

从 Releases 下载 `obsidian-dsh.zip`，解压到：

```
<你的 vault>/.obsidian/plugins/obsidian-dsh/
├── main.js
├── manifest.json
├── styles.css
└── harness-bridge.mjs      # 历史读写必需，必须与 main.js 一起安装
```

重启 Obsidian，在 **设置 → 第三方插件** 中启用 **DeepSeek Harness**。

### 方式二：从源码构建

仓库只提交源码，`main.js` 与 `harness-bridge.mjs` 是构建产物（已在 `.gitignore` 中），因此**克隆后必须构建一次**才能使用：

```bash
npm install
npm run build      # 类型检查 + 生产构建，输出 main.js 与 harness-bridge.mjs
```

然后把 `main.js`、`manifest.json`、`styles.css`、`harness-bridge.mjs` 复制到 `<vault>/.obsidian/plugins/obsidian-dsh/`，或使用：

```bash
DSH_VAULT=/path/to/vault node scripts/deploy.mjs
```

## 前置条件

- Obsidian 桌面端 1.5+（`isDesktopOnly: true`，移动端不可用）
- Node >= 24.9（dsh 要求；Obsidian 内置运行时太旧，插件会使用外部 Node）
- 已安装并登录 dsh：`npm i -g @deepseek-ai/dsh`，或本地有 deepseek-harness 源码并已构建 `apps/cli/lib/bin.js`
- dsh 凭据位于 `~/.dsh/.credentials.yaml`，插件直接复用

## 首次连接

插件**不包含任何机器相关的默认路径**。安装后打开 设置 → DeepSeek Harness，在「连接」区块：

1. 点「自动探测」：按 `设置路径` → `PATH` → 全局 npm 安装 → 本地源码 → `npx` 的顺序查找，找到后写入配置并自动启动内核
2. 或手动填写 **dsh 路径**：可执行文件、`bin.js`，或 deepseek-harness 仓库目录；填完点「测试连接」或「重启内核」
3. Node 路径留空即可：插件会检查 PATH、Homebrew、nvm/fnm/Volta，并跳过低于 24.9 或无法运行的版本

对话面板标题下方会显示「已连接 / 未连接」，未连接时点击可直接跳到设置页，不必先发一条消息才知道路径错了。

## 对话上下文

- 当前笔记默认显示在输入框上方，点击文件标签的 `×` 可移除；本次会话内切换回来或修改笔记不会把它自动加回。
- 点击「添加文件」按文件名／路径搜索，可多次添加不同文件。所有文档只发送文件名和 `file://` URI，由 harness 按需读取磁盘内容，不附带全文；选中文字仍直接发送。
- 在编辑视图或实时预览中选中文字，输入框上方立即显示文字、来源和行号。
- 粘贴或拖入的图片保存在 Obsidian 的附件目录（遵循「文件与链接 → 新附件的默认位置」），并在光标处插入 `![[...]]`。发送时只解析本轮输入里的图片引用。
- 发送时固定这一轮的文件 URI、选区和图片，再构造 ACP `session/prompt` 的文本块：引用及选区在前，用户问题在后。
- 移除上下文影响后续发送，不会删除 harness 已经收到的会话历史；需要清空历史请新建会话。

## 开发

```bash
npm install
npm run dev        # watch 模式，输出 main.js 和 harness-bridge.mjs
npm run build      # 类型检查 + 生产构建
npm test           # 单元测试
DSH_SOURCE=/path/to/deepseek-harness node scripts/smoke-live.mjs   # 离线流式联调
DSH_VAULT=/path/to/vault npm run deploy
```

`DSH_VAULT` 没有内置默认值，未设置时脚本会直接报错，避免把产物写到别人的目录。

## 历史与 dsh web

聊天记录由 harness 自己保存，插件只保存笔记到会话 ID 的映射（`data.json`，不提交到仓库）。历史面板通过随插件部署的 `harness-bridge.mjs` 调用 harness 的 `sessionQuery` 服务，读取经过 replay 校验的事件日志。

点击「新建会话」只打开本地草稿，首次发送时才创建 harness 会话。没有消息或工具记录的旧空会话不显示在插件历史中。

历史预览不占用会话写锁；继续提问时才恢复会话，每轮完成或失败后关闭会话、保存并释放写锁。若同一会话正在 web 中使用，先在 web 中关闭再从插件继续。

当前 harness 的 web 工作区不会自动登记其他 ACP 进程创建的会话。部署插件后运行一次：

```bash
DSH_VAULT=/path/to/vault node scripts/configure-dsh-web.mjs
```

脚本先备份 `~/.dsh/profiles/web/cordis.patch.yml`，再加入插件的历史登记扩展。插件与 web 必须使用同一 `DSH_HOME`（默认 `~/.dsh`）。

## 探测顺序

1. 设置页显式路径（可执行文件 / `bin.js` / 源码目录）
2. `PATH` 中的 `dsh`
3. 全局 npm / pnpm 安装目录中的 `@deepseek-ai/dsh`（读取其 `package.json` 的 `bin`）
4. `<dshSourcePath>/apps/cli/lib/bin.js` + 外部 Node
5. `npx -y @deepseek-ai/dsh`（首次启动较慢）

## 架构

```
ChatView / 命令
   └─ DshPlugin（内核生命周期、会话映射、审批策略）
        ├─ locator.ts   探测 dsh 与 Node，校验版本
        ├─ process.ts   spawn `dsh --profile acp`，stderr 进环形日志
        ├─ history-client.ts → harness-bridge.mjs → sessionQuery / workspaceRegistry
        └─ acp-client.ts
             ├─ initialize / session.new|resume|list|close / prompt / cancel
             ├─ session/update → DshEvent（message / thought / tool / plan / usage）
             └─ session/request_permission → ApprovalModal
```

一个插件实例复用一个 dsh 进程；每个笔记映射一个持久会话，会话 id 存于插件 `data.json`。

## 已知限制

- ACP 不支持客户端注入自定义工具；需要 Obsidian 特有检索（标签、wikilink、frontmatter）时，可在 `session/new` 的 `mcpServers` 挂本地 MCP server（二期）
- 图片内联依赖模型声明 `inputModalities` 包含 `image`；否则插件只发送图片路径
- dsh 当前为 `0.2.2-rc` 版本，协议可能漂移；未知 `session/update` 类型会被静默忽略
- 依赖 `@agentclientprotocol/sdk@1.4.0`，不要升级到 2.x（与 dsh-acp 不兼容）

## 许可证

[MIT](LICENSE)。打包后的 `main.js` 内联了 `@agentclientprotocol/sdk`（Apache-2.0），分发构建产物时请一并保留 `THIRD-PARTY-NOTICES.md`。

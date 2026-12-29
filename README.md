# dsh-agenthost

给 DeepSeek Harness 用的轻量 CodexHost 式多 Agent 层：通过本机已安装并登录的 **豆包**、**WorkBuddy（国际版）** 或 **WorkBuddy CN** 运行独立线程，随时查看进度、续聊或取消。三种引擎也可以直接作为 DSH 的模型提供方，在模型选择器里选中后对话，并在输入框旁查看对应账号的积分与模型倍率。全部走各引擎自带的 ACP 协议，不启动 CodexHost 进程，不做账号池切换。

## 在模型选择器里直接使用

安装并启用插件后，DSH 模型选择器里会出现三组提供方（国际版在内部分组里明确叫 Global，和连接器的 `workbuddy` 指国内版区分开）：

| 提供方显示名 | 引擎 |
| --- | --- |
| 豆包 AgentHost | 豆包 |
| WorkBuddy Global AgentHost | WorkBuddy 国际版 |
| WorkBuddy CN AgentHost | WorkBuddy CN |

选中的每个 WorkBuddy 模型都会在名称后显示积分倍率（如 `V4.1-Flash · x0.11`），与连接器模型的显示方式一致；豆包 CLI 不提供倍率，所以只显示模型名。选中任意模型即可在 DSH 对话里直接发消息，不再需要把任务当成独立线程委派。模型列表由对应引擎的 ACP `configOptions` 自动发现，缓存在 `%DSH_HOME%\agenthost\model-catalog.json`；发现失败时使用内置兜底列表。倍率来自 ACP 模型描述，只影响显示名，不改变模型 id、请求参数或缓存。

默认只把当前 DSH 会话的文本历史交给外部引擎，不转发 DSH 的系统提示词和工具，也不允许外部引擎调用本地工具（嵌套工具默认关闭）。模型尝试使用文件或命令工具时，插件会拒绝权限并返回“嵌套工具未开启”的普通说明，本轮对话正常结束；WorkBuddy 随后返回的 `cancelled / PERMISSION_DENIED` 也按该策略提示处理，不会显示成 `AGENTHOST_CANCELLED` 请求失败。需要让外部引擎使用自己的工具时，可在插件配置里设 `allow_nested_tools: true`，并自行承担文件修改与命令执行风险。模型请求的工作目录由 `model_cwd` 指定；未设置时用宿主进程工作目录。

模型模式与下面的线程工具是两套独立记录：模型模式按 DSH 会话在插件进程内记住 ACP `sessionId` 和一条温连接。同一会话的下一轮会直接复用仍在运行的 ACP 子进程；插件重载、DSH 重启或连接空闲过期后，会在新 ACP 会话中附带 DSH 的文本历史，而不是跨进程原生 `loadSession` 续接。

### 图片与文件附件

当前用户消息里的图片和文件会按引擎在 ACP `initialize` 中声明的 `promptCapabilities` 转发：图片在支持 `image` 时作为 ACP `image` 块发送；文件在支持 `embeddedContext` 时作为 ACP `resource` 块发送（UTF-8 文本走 `text`，二进制走 `blob`）。引擎没有声明对应能力时，插件发送明确的文字说明，告诉模型当前无法读取该附件，避免模型猜测内容或搜索本地文件。历史消息只重放文本占位，不重放附件内容。

DSH 会在适配器之前把所有文件块投影成带本机路径的 `[File ...]` 文本。插件只恢复符合 DSH 内容寻址布局的附件：路径必须位于 `attachments/v1/files/<2位哈希>/<64位SHA-256>/<文件名>`，文件大小、完整 SHA-256 和句柄里的 8 位摘要都必须匹配，才会读取并内嵌。用户伪造的句柄、工作区外的路径、被篡改或不可读的附件只会得到不含路径的安全占位说明，不会读取任意本地文件。历史消息中的文件句柄同样会被替换成占位文本，不向引擎暴露路径。

单文件默认上限 10 MB，单轮最多 10 个附件、总计 20 MB；超限会在发送前拒绝并说明原因。可在插件配置里调整：

```yaml
attachment_max_bytes: 10485760       # 单文件上限，默认 10 MB
attachment_max_count: 10             # 单轮附件数量上限
attachment_max_total_bytes: 20971520 # 单轮附件总大小上限，默认 20 MB
```

附件转发只覆盖模型模式的当前用户消息；线程工具仍只接收文本消息。

### 取消、空闲超时与温连接

发送中的停止按钮会中断当前 ACP 流并等待子进程退出。引擎连续 **5 分钟**没有任何输出或进度时，也会自动取消这一轮，避免一直停在“思考中”。空闲超时可在这条插件配置里调整：

```yaml
idle_timeout_ms: 300000   # 默认 300000；设为 0 关闭空闲超时
```

也可以用环境变量 `DSH_AGENTHOST_IDLE_TIMEOUT_MS` 覆盖。超时后会返回明确的错误提示；线程工具自己的 `timeout_minutes` 仍然独立生效。

同一 DSH 会话的一轮正常完成后，ACP 子进程会保留 **2 分钟**供下一轮直接复用，省去再次启动引擎、初始化和新建会话的时间。这个时间可单独调整：

```yaml
keepalive_ms: 120000   # 默认 120000；设为 0 每轮结束都关闭 ACP 子进程
```

环境变量 `DSH_AGENTHOST_KEEPALIVE_MS` 同样生效。用户停止、空闲超时、引擎报错、切换引擎或 DSH 会话不再匹配时，插件会关闭对应子进程；插件卸载或 DSH 退出时也会清理。温连接只省去启动开销，模型自身思考时间不受影响。

如果嵌套工具关闭（默认）时外部引擎要求文件或命令权限，插件选择拒绝并结束这一轮为普通说明，不显示红色错误或“引擎取消了本次请求”。只有用户主动停止、空闲超时或引擎真的中断请求时才会按取消处理。

### 上下文大小与预热

WorkBuddy / WorkBuddy CN 模型支持在模型选择器底部的 **上下文大小** 选择窗口大小；选项由当前引擎的 ACP `configOptions` 探测得到（例如 `300K`、`1M`），默认跟随引擎当前值。选择后写入 `%DSH_HOME%\agenthost\preferences.json`，从下一轮对话生效；DSH 的上下文占用与压缩阈值按新窗口计算。豆包 CLI 不提供可调整项，菜单会显示固定的 `128K` 且禁用。

选中或切换模型后，插件会提前 120ms 预热对应引擎：启动 ACP 子进程、完成 `initialize` 并创建首个引擎会话（`session/new`），下一轮第一次发消息时直接复用这个进程和会话，省去启动、初始化与建会话时间。预热按 DSH 会话区分：当前会话已有温连接时，切换模型不会重复起进程；新会话会再预热一个进程。若发消息时预热还没完成，会等待同一个进程，不会重复冷启动。预热进程 90 秒未使用会自动关闭。也可通过配置调整：

```yaml
prewarm_ms: 90000   # 默认 90000；设为 0 关闭预热
```

环境变量 `DSH_AGENTHOST_PREWARM_MS` 同样生效。宿主新增本机回环只读/写入路由 `GET|POST /plugins/dsh-agenthost/context` 与 `POST /plugins/dsh-agenthost/prewarm`；探测结果缓存在 `%DSH_HOME%\agenthost\context-options.json`（成功 10 分钟、失败 30 秒）。

## 查看账户、积分与倍率

在 DSH Web 界面（含 Claude 主题）输入框底部的模型名称左侧，会直接显示当前 AgentHost 模型的账号与积分摘要：`WB Global · 610`、`WB CN · 3,052` 或 `豆包 · 已登录`；积分取该区域当前选中账号的余额（与连接器输入框旁的读数一致，不跨账号相加），数据加载中显示 `…`，读不到时显示 `—`。账号名称与积分只来自自己的 AgentHost 提供方，不会混用其他提供方的数据。点击这段摘要会打开弹窗查看三个引擎的账号、积分与模型倍率；在模型选择菜单里也有 **账户与倍率** 入口，打开同一个弹窗。右上角的刷新按钮会跳过缓存重新读取。

- **WorkBuddy Global / WorkBuddy CN**：读取当前选中账号的积分余额、即将过期积分与到期时间，以及目录里每个模型的积分倍率。存在生效中的促销时显示促销标签或折后倍率。数据来自本机 DSH 的 `dsh-connect-workbuddy` 连接器只读接口（连接器的枚举名分别是 `workbuddy-global` 和 `workbuddy-cn`），插件不会切换账号、领取或消费积分。
- **豆包**：只显示 CLI 登录状态和脱敏账号标识。豆包 CLI 目前不提供积分余额与模型倍率，因此这里明确显示“暂无数据”，不会猜测数值。
- **读不到时**：对应连接器未启用、未登录或接口不可用时会显示原因和重试入口，不影响模型对话。

宿主新增只读路由 `GET /plugins/dsh-agenthost/usage?provider=<agenthost-workbuddy|agenthost-workbuddy-cn|agenthost-doubao>`，仅接受本机回环请求，响应带 `cache-control: no-store`；相同查询在插件内缓存 30 秒，刷新时带 `refresh=1`。连接器冷启动时 `/usage` 可能耗时 5–9 秒，插件的读请求超时为 20 秒；前端读取失败时会自动重试一次，避免刚切换模型时把 `—` 留在读数位置。从旧版本升级后需要重启一次 DSH 宿主，让新路由生效。

## 工具

| 工具 | 作用 |
| --- | --- |
| `agenthost_delegate` | 新建线程并后台启动任务，立即返回 `thread_id` |
| `agenthost_check` | 查看状态、输出或错误；`wait_seconds` 最多阻塞等待 30 秒 |
| `agenthost_message` | 对空闲线程发后续消息，通过 ACP `loadSession` 延续上下文 |
| `agenthost_list` | 列出线程（可按状态 / Agent 过滤） |
| `agenthost_cancel` | 取消运行中的线程（先 ACP cancel，超时后终止进程树） |
| `agenthost_engines` | 检查三个引擎的安装、版本、登录状态；不发模型请求 |

`agent` 可选 `auto`、`doubao`、`workbuddy`、`workbuddy-cn`。`auto` 优先选择可用且不是“需要登录”的引擎。

`model`、`effort`、`permission` 可在线程创建或续聊时指定：

| 引擎 | model 示例 | effort | permission |
| --- | --- | --- | --- |
| 豆包 | `seed-2-2-preview` | `none`…`max`（常见 `low`/`medium`/`high`） | `full`（`always_allow`）/ `ask`（`ask_risky`） |
| WorkBuddy / WorkBuddy CN | `hy4.1-flash`、`deepseek-v4.1-flash` | `none`…`max`（映射到 `thought_level`） | `full`（`fullAccess`）/ `ask`（`default`） |

`permission` 默认 `full`：允许被委派的 Agent 自动修改工作目录里的文件、执行命令。需要更保守的行为时传 `ask`；在无交互终端中，需要确认的操作可能失败或超时。如果引擎不提供要求的配置项或不接受该值，本次运行会明确失败，不会悄悄降级。

## 环境要求

- DSH `0.4.0-rc.1` 或兼容的 `0.4.x`。
- 豆包：已安装 `@bytedance/doubao-cli` 并登录。插件按 DSH 内置路径、`PATH`、常见 npm/pnpm 全局目录查找，入口可用 `DSH_AGENTHOST_DOUBAO_ENTRY` 覆盖。
- WorkBuddy 国际版：已安装并登录 **WorkBuddy AI** 桌面端。插件查找 `WorkBuddyAI-app.exe` 及其 `resources/app.asar.unpacked/cli/bin/codebuddy`，只使用该桌面端自带的 CLI 与登录态。
- WorkBuddy CN：已安装并登录 **WorkBuddy** 桌面端（`WorkBuddy-app.exe`）。它与国际版是两套独立安装和登录态。
- 可用 `DSH_AGENTHOST_WORKBUDDY_APP` / `DSH_AGENTHOST_WORKBUDDY_CN_APP` 指向自定义安装目录。插件会核对桌面端安装目录与内置 CLI 是否存在。

## 安装

在 DSH 里通过插件管理器安装这个目录（bundle 目标）：

```text
plugin_manager action=install_bundle target=<绝对路径>\dsh-agenthost
```

安装后可用 `plugin_manager action=list_plugins` 或 `cordis_inspect` 确认 `dsh-agenthost` / `agenthost` 已加载。安装或更新后如果工具没有出现，重启 DSH 宿主让新 bundle 生效。

## 实现方式

- 豆包：Windows 上如果使用真实的 `@bytedance/doubao-cli` npm 包且 `%LOCALAPPDATA%\doubao_cli\app\current\doubao.exe` 存在，就直接以隐藏窗口启动原生可执行文件的 `acp serve`，并补齐 CLI 的 `DOUBAO_CLI_NPM_*` 环境变量，绕开 `run.cjs` 二次启动时弹出的控制台窗口。其他情况或自定义 `DSH_AGENTHOST_DOUBAO_ENTRY` 仍以 `ELECTRON_RUN_AS_NODE=1` 运行 `run.cjs`。
- WorkBuddy 国际版 / CN：以桌面端 Electron 可执行文件作为 Node 运行时，加载桌面端内置的 CodeBuddy CLI，走 `--acp`。启动前注入一小段本地凭据引导脚本，让 CLI 使用桌面端已登录的账号；不会复制、读取或输出密码。
- 模型模式下，同一 DSH 会话的 ACP 子进程默认保温 2 分钟，后续轮次直接复用同一进程和 `sessionId`；线程工具仍每轮运行独立 ACP 子进程并在续聊时 `loadSession`。WorkBuddy 重放的历史更新不会混入本轮输出。
- 登录态预检只看本地安装与凭据文件是否存在；预检通过后仍可能因会话过期等原因在运行时失败，错误会写回线程。
- 不调用 CodexHost，不启动 CodexHost 进程，不做账号池切换，也不使用非官方远程代理。

## 数据

线程元数据（任务文本、结果、ACP session_id、日志尾部）保存在：

```text
%DSH_HOME%\agenthost\threads.json
```

DSH 重启或插件重载时，正在运行的线程会被标记为 `interrupted`；只要已经拿到 `session_id`，仍可用 `agenthost_message` 续聊。模型请求由对应引擎按各自账号与条款发出；插件本身只把数据写入本地 DSH 数据目录。

## 验证

用 DSH 自带的 Electron-as-Node 运行时跑真实集成测试：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\native-smoke.mjs' doubao
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\native-smoke.mjs' workbuddy
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\native-smoke.mjs' workbuddy-cn
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\model-adapter-smoke.mjs'
```

脚本会各跑两轮：先让引擎记住数字 47，再续聊询问该数字，验证模型/权限配置与 `loadSession`。`workbuddy-cn` 需要先在桌面端登录；未登录时会按预期返回“尚未登录”的错误。

2026-12-26 已在 DSH 会话内实测：`agenthost_engines`、`agenthost_delegate`、`agenthost_check`、`agenthost_message`、`agenthost_list` 均可用；豆包返回 `DSH_AGENTHOST_OK`，WorkBuddy 返回 `DSH_AGENTHOST_WB_OK`，续聊第二轮仍正确返回该串字符。WorkBuddy CN 登录后也通过了原生两轮测试：首轮 `OK`，续聊正确返回 `47`。

模型提供方同样已在实时 DSH 中验证：刷新后模型选择器出现三组 `AgentHost` 提供方；在测试会话里选择“豆包 2.2 Turbo”发送消息，收到 `OK`；切换到 WorkBuddy 的 `DeepSeek-V4.1-Flash` 后继续发送消息，收到回复 `Ready.`。直接流式测试也通过：`model-adapter-smoke.mjs` 三个引擎分别返回 `ADAPTER_OK`、`ADAPTER_WB_OK`、`ADAPTER_CN_OK`，均以 `finish: {"kind":"stop"}` 结束。

2026-12-27 还验证了取消、空闲超时和账户视图：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\usage-smoke.mjs'
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\adapter-abort-smoke.mjs'
```

`usage-smoke.mjs` 覆盖倍率/促销时段、积分合并、缓存和回环校验；`adapter-abort-smoke.mjs` 用假 ACP 引擎验证用户取消与 5 分钟空闲看门狗都能结束流。实时数据读取已对三个引擎验证：WorkBuddy 国际版与 CN 返回账号积分和模型倍率，豆包返回已登录状态但没有积分/倍率数据。账户弹窗、模型菜单面板、刷新、键盘切换和 Esc 关闭在隔离宿主中通过了界面验证；模型名称左侧的账号/积分摘要也已在实时 DSH 中验证（`WB Global · 610`、`WB CN · 3,052`、`豆包 · 已登录`）。连接器冷启动时 `WB CN` 曾因 8 秒读超时短暂显示 `—`；将读超时提高到 20 秒并加入一次前端自动重试后，切换模型和冷启动读数均正常。

2026-12-28 实测与回归：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\adapter-permission-smoke.mjs'
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\doubao-launcher-smoke.mjs'
& 'D:\DeepSeek Harness\DeepSeek Harness.exe' 'D:\dshWork\工作台\dsh-agenthost\test\adapter-keepalive-smoke.mjs'
```

- `doubao-launcher-smoke.mjs`：以真实包名构造的临时假包会走原生隐藏启动；自定义/测试入口仍走 `run.cjs` 包装器。同时验证豆包登录状态读取：原生 `doubao.exe auth status` 直接传 `auth status`，包装器则继续传 `run.cjs auth status` 并带 `ELECTRON_RUN_AS_NODE=1`。
- `adapter-permission-smoke.mjs`：默认策略把嵌套工具请求转成普通说明；显式 `allow_nested_tools: true` 时才允许工具并返回结果。
- 真实豆包原生 ACP 请求返回 `OK` 并以 `finish: {"kind":"stop"}` 结束（约 8 秒），期间 `doubao.exe` 子进程 `MainWindowHandle` 均为 `0`，没有控制台窗口。
- 真实 WorkBuddy CN（`fast-model`）被要求调用工具时，以 `finish: {"kind":"stop"}` 返回普通说明，而不是 `AGENTHOST_CANCELLED`（约 9 秒）。
- `adapter-keepalive-smoke.mjs`：假 ACP 引擎验证同一会话两轮复用同一个 pid 的进程、空闲到期后关闭并在下一轮重建、图片附件产生明确的“看不到图片”提示；`adapter-permission-smoke.mjs` 结束时释放温连接，测试不会等待默认保温时间。
- `adapter-context-prewarm-smoke.mjs` / `fake-acp-context.mjs`：假 ACP 引擎验证上下文选项探测、按模型保存/清除偏好、模型切换回退默认，预热时提前创建会话并捕获配置项，预热进程被下一轮复用、请求赶上进行中的预热时不重复起进程、按会话区分温连接与预热，以及到期自动回收。
- `adapter-attachments-smoke.mjs` / `fake-acp-attachments.mjs`：假 ACP 引擎验证文本请求不变、图片和文本/二进制文件按能力转成原生 ACP 块、不支持时的文字降级、混合能力、历史前缀、大小/数量/取消限制，以及 DSH 文件句柄的 SHA-256 校验、伪造路径拒绝、篡改回退和历史路径清理。
- 真实豆包 `seed-2-2-preview` / medium 连续四轮：同一 ACP 进程（pid `8588`）复用，四轮总耗时 7.79s / 11.72s / 6.06s / 5.01s（首字 5.68s / 9.11s / 3.94s / 3.17s）；另开新会话为 6.54s。模型推理波动明显，温连接主要省去约 1.8s 的启动/建连开销，不能保证每轮都更快；带 18k 历史的全新会话基准为 7.73s，长历史不是本轮卡顿主因。
- 2026-12-28 17:05 实时 DSH 会话 `只回复 OK` 连续两轮分别约 11s、7s，两轮之间 `doubao.exe` 进程 PID `20192` 保持不变；末轮结束约 2 分钟后该进程随 `keepalive_ms` 到期自动退出，确认实时宿主也会复用并回收温连接。
- 慢轮排查：一次带截图的豆包请求耗时 657.9s、思考 15.1 万字符，因为旧提示只写了 `[image attached]`，模型不断搜索截图；现在图片会明确提示不可见。WorkBuddy/CN 的 1861s 卡死由 5 分钟空闲看门狗与停止按钮修复覆盖。
- 2026-12-28 18:23 实时 DSH 验证：选择 `WorkBuddy Global AgentHost · Gemini 4 Carbon · x1.99` 后，模型菜单的“上下文大小”从“选择 AgentHost 模型后可调整”变为可调；弹窗显示默认 `300K` 与 `1M`，选择 `1M` 后 `/context` 返回 `preference: 1000000`、`preferenceValid: true`，`preferences.json` 写入成功；切到 `豆包 2.2 Turbo` 后菜单显示“当前 128K”并禁用；`POST /prewarm` 返回 `{"ok":true}`。

## 限制

- 非交互式调用；`ask` 权限模式遇到需要确认的操作时可能失败或超时。
- 同一线程同一时间只跑一轮；运行中发消息会被拒绝，请先 `check` 等待或 `cancel`。
- `agenthost_check` 返回结果文本最多约 16,000 字符；完整结果保留在线程记录里（单轮上限 200,000 字符）。
- 只记录最终文本、最近工具名和日志尾部，不保存完整工具调用轨迹或中间推理。
- 模型提供方为实验性接入：依赖各桌面端自带的 CLI 与 ACP 配置项；当前验证版本为豆包 CLI（本机已安装）、WorkBuddy `5.13.4`、WorkBuddy CN `5.13.2`。升级引擎后如果配置项改名，插件会明确报错。
- 模型上下文窗口默认使用保守下限（豆包固定 `128000`；WorkBuddy / CN 可在菜单中按引擎探测结果调整）；不同模型实际容量可能更大，超长对话请以引擎自身限制为准。
- 附件转发依赖引擎的 ACP 能力声明和 DSH 的附件存储布局；不支持或布局不匹配时会明确提示模型“附件不可读”，不会把文件内容硬塞进文本。图片/文件只在模型模式当前消息中转发，线程工具不支持附件。
- 模型模式下同一 DSH 会话串行执行；切换引擎时会新建对应引擎的 ACP 会话并附带文本历史。线程工具与模型模式的记录互不合并。
- 模型模式的温连接只复用同一 DSH 会话、同一引擎的后续轮次；首轮、切换引擎、插件重载或空闲超过 `keepalive_ms` 后仍需重新启动和初始化 ACP 进程。
- 积分、倍率与促销信息是本地连接器和模型目录的只读快照（缓存 30 秒），可能晚于对应客户端；最终以官方客户端显示为准。豆包没有可读的余额/倍率接口，界面不会编造数据。

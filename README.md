# 知序 · Zhixu Order

AI 会话开多了，不用挨个翻。知序在 Orca 右侧栏告诉你哪些等你处理、哪些还在跑、哪些在等别人，点一下就切过去。

![知序侧栏把 AI 会话分成待我处理、等别人、AI 处理中三组](assets/listing/cover.webp)

- **先办要紧的**：等你回答或批准的会话会标出来，也可以自己设截止、置顶。
- **暂时不办就推迟**：选今晚、明早或下周一，到点回到待处理。
- **找回以前的会话**：标题和聊天正文一起搜。
- **看上下文用量**：点开就能压缩，不用切过去。
- **随手记灵感**：可以设提醒，要做时直接新开会话。

点击状态栏的「知序」或按 `⌘⇧O` 打开。图中为示例数据。

*A session inbox for Orca: see which agent chats need you, which are still running and which are waiting on someone else. macOS only, Chinese UI.*

## 安装与更新

从旧的本地安装切换前，先执行 `orca plugin uninstall local.zhixu-order`，避免两份知序同时运行。

- 在 Orca 插件商店搜索「知序」，打开条目并按提示授权。
- 也可以注册[知序插件目录](https://github.com/Rivenle2/zhixu-orca-catalog)。在终端运行 `orca plugin catalog add Rivenle2/zhixu-orca-catalog`，核对 Orca 提示的目录地址和授权指纹，再按提示完成授权。非官方目录每 6 小时检查一次，新发现的版本有 12 小时冷静期。旧版升到新增 `settings:own` 权限的版本时，请在 Orca 插件页重新批准。
- 已登记版本升级后，侧栏会显示一次更新说明。点击「知道了」后会记住本次阅读状态。

## 工作区排序

在 Orca 设置的知序插件条目中填写「优先工作区目录名」「工具与基础设施目录名」「个人生活目录名」。用逗号分隔目录名，例 `client-a, project-b`。修改后侧栏立即重排，设置随 Orca 保留。

可选本机配置位于当前数据目录的 `workspace_profile.json`，默认是 `~/.zhixu/workspace_profile.json`。可填写 `clientPrefixes`、`clientShorts`、`toolSubs`、`lifeSubs` 数组，也可添加灵感归类规则、目录和消息渠道标签。Orca 设置页显示清单中的静态默认值。未经修改的默认值会沿用本机配置。保存空字符串可显式清空对应分类。

## 系统支持与隐私

当前支持 macOS，需要 Orca 1.4.300 或更新版本及 Python 3。通过原生标签页执行聚焦和关闭等操作时，需要在 macOS 的「系统设置 → 隐私与安全性 → 辅助功能」中授权相应宿主。Windows 暂未适配本地数据库路径和标签页自动化。

以下四个 Orca 内部 SQLite 数据库仅在本机严格只读访问。插件不会写入这些数据库，也没有遥测。待 Orca 官方 Host API 覆盖这些能力后，插件会迁移到官方接口。

- `agent-session-domain.db` 提供会话、标签与历史。
- `profile-state.db` 提供工作区与标签的焦点状态。
- `orchestration.db` 提供编排工作者状态。
- `last-status.db` 提供 Agent 最近一次运行状态。

搜索聊天正文时，插件也会在本机只读查询 Orca 的全文索引 `ai-vault/session-search.sqlite`。

插件默认将置顶、推迟、完结、灵感等状态保存在独立目录 `~/.zhixu/`，不会访问 `~/.claude/`。卸载后，如需删除这些状态，可执行 `rm -rf ~/.zhixu`。该命令只清理知序插件自有目录。

## 高级设置

两个开关都在 Orca 的知序插件设置中，默认关闭，修改立即生效。

- **允许外部页面跳回 Orca 会话**。开启后，本机网页中转服务可以连接 `~/.zhixu/runtime/focus.sock`。若同时开启旧目录联动，路径改为 `~/.claude/attention/runtime/focus.sock`。也可通过 `ZHIXU_FOCUS_SOCK` 指定路径，监听目录须归当前用户且仅本人可访问。关闭后停止监听并断开现有连接。支持 `ping` 检查连接、`resolve_session` 核对会话、`focus_session` 聚焦会话（必要时重开）。会话操作只接受 UUID。需要自动切换标签时，须在 macOS「系统设置 → 隐私与安全性 → 辅助功能」授予对应宿主权限。
- **接入本机旧目录与协作工具（~/.claude）**。仅在已有旧版知序后台、等待账或盯回信脚本需要共用数据时开启。开启后改用 `~/.claude/attention/`，并读取 `~/.claude/state/` 下的等待账、回信状态和投递回执。可以在旧目录的 `workspace_profile.json` 通过 `localTools` 配置待确认日程数据及协作脚本，支持相对用户目录或绝对路径。绑定监听、标记发出、结清等待、处理待确认日程或手动刷新过期日程时按需调用对应脚本。常规回信轮询由用户系统的定时服务负责。开启旧目录联动会记录存活心跳，配置回信脚本且有待回复的微信等待时会每 15 秒轻量核对一次状态。默认关闭时停用这项定时任务、心跳写入和外部脚本。关闭后切回 `~/.zhixu/`，两个目录的数据各自保留，已经开始写入的脚本可自然结束。

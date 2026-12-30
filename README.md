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

可选本机配置位于 `~/.claude/attention/workspace_profile.json`。可填写 `clientPrefixes`、`clientShorts`、`toolSubs`、`lifeSubs` 数组，也可添加灵感归类规则、目录和消息渠道标签。Orca 设置页显示清单中的静态默认值。未经修改的默认值会沿用本机配置。保存空字符串可显式清空对应分类。

## 系统支持与隐私

当前支持 macOS，需要 Orca 1.4.300 或更新版本及 Python 3。通过原生标签页执行聚焦和关闭等操作时，需要在 macOS 的「系统设置 → 隐私与安全性 → 辅助功能」中授权相应宿主。Windows 暂未适配本地数据库路径和标签页自动化。

看板原始数据在本机只读访问，插件没有遥测。用户操作会在本机保存整理状态和设置，也可以让 Orca 切换会话、启动代理或执行相关操作。日程和回信可通过本机配置的 `localTools` 接入。路径支持相对用户目录或绝对路径。首次使用时，灵感可在现有工作区或用户目录启动。

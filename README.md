# dsh-dingtalk-bot

DeepSeek Harness（DSH）插件：把**钉钉企业内部应用机器人**接入 DSH。群成员 @机器人 下达任务，
DSH 在指定项目工作区内以 agent 执行，最终回复以 markdown 渲染回群。支持文本与图片（视觉模型看图）。

![icon](./icon.svg)

## 特性

- **Stream 模式接入**：出向 WebSocket，无需公网回调地址；凭证存于 DSH 设置（密钥写只读）
- **双向文本 + 图片**：图文混排（richText）消息自动拆解；图片经钉钉下载接口取回、作为视觉附件进会话
- **工作区绑定**：群会话 → 项目目录路由表；会话自动挂载到 DSH 侧边栏对应项目分组
- **会话记忆跨重启**：群→会话映射持久化，DSH 重启后恢复原会话；`/new` 主动重置
- **设置界面**：插件卡片内表单（开关、凭证、路由、白名单、超时、回复长度），改后热生效
- **headless 工具可用**：机器人会话注入部署默认 agent 预设（bash/文件工具），审批请求由插件自动应答
  （文件操作仍受 DSH 沙箱限制在配置工作区内）
- **健壮性**：回调去重、同群串行、超时保护、失败原因如实回群、markdown 分片

## 安装

见 [INSTALL.md](./INSTALL.md)（跨设备通用）。概要：拷贝目录 → DSH 内安装为 bundle →
目录内 `pnpm install`（`@deepseek-ai/schemastery` 版本须与目标 DSH 一致）→ 设置页填凭证与路由。

## 配置项

| 字段 | 说明 |
|---|---|
| `enabled` | 主开关 |
| `clientId` / `clientSecret` | 钉钉企业内部应用凭证 |
| `routes` | 每行 `会话cid=工作区绝对路径` |
| `defaultWorkspace` | 路由缺失时的兜底工作区 |
| `allowedStaffIds` | 群内白名单（staffId），留空不限制 |
| `taskTimeoutMs` / `maxReplyChars` | 单任务超时 / 回复分片长度 |

## 文档

- [docs/DETAIL.md](./docs/DETAIL.md)：使用细节、钉钉开放平台配置步骤、已知限制
- [INSTALL.md](./INSTALL.md)：跨设备安装与注意事项

## 插件市场索引

[market-index.json](./market-index.json) 是 DeepSeek Harness 插件市场 format-1 索引（已用官方
`dsh-plugin-market-index` 校验器验证）。仓库公开后：

1. 索引 URL：`https://raw.githubusercontent.com/unphp/dsh-dingtalk-bot/master/market-index.json`
2. 其他用户在 DSH 的插件市场设置里添加该索引 URL（Discover 页搜索即可安装；市场 bundle 为实验功能，
   出厂默认关闭且默认无索引源，需用户自行添加）
3. 安装目标为 commit 钉死的 `git+https://github.com/unphp/dsh-dingtalk-bot.git#<sha>` spec

**发新版本**：bump `package.json` 版本 → 在索引 `versions` 数组头部追加一条指向该发布 commit 的
条目（git source 需 40 位小写 sha）→ 推送；raw URL 始终提供最新索引内容。

## 开发说明

- `index.js` 为 Host 半（cordis 插件，`apply(ctx, config)`）；`client.js` 为 Web 设置页半
- 修改 Host 代码需重启 DSH；修改 client 代码刷新页面即可
- 依赖：`dingtalk-stream`（MIT）、`@deepseek-ai/schemastery`（与运行版本精确一致）

## License

[MIT](./LICENSE)
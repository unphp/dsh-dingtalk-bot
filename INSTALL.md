# 跨设备安装指南

本插件为纯 Node 实现（无原生依赖），钉钉企业内部应用凭证与设备无关，可在任意运行 DSH Desktop 的设备上复用。

## 1. 拷贝插件目录

把整个 `dsh-dingtalk-bot/` 目录拷贝到新设备（例如 `~/dsh-plugins/dsh-dingtalk-bot/`）。

- 可以**不带** `node_modules/`（推荐，见第 3 步重新安装）；
- 若离线拷贝带 `node_modules/` 也可用（依赖均为纯 JS），但需确认其中
  `@deepseek-ai/schemastery` 版本与新设备 DSH 自带版本一致。

## 2. 在新设备上安装为 bundle

在新设备的 DSH 里，让本机助手（或插件管理入口）执行 bundle 安装，目标为插件目录的**绝对路径**：

```
plugin_manager install_bundle  target=<插件目录绝对路径>
```

安装会在该设备的 profile `node_modules/@local/` 下建立符号链接，加载器读取包内
`cordis.patch.yml` 注入设置行（命名空间 `dingtalk-bot`）。

## 3. 安装依赖

链接安装的包不会自动装依赖。在插件目录内用该设备 DSH 自带的 pnpm 安装：

```
~/.dsh/dsh-runtimes/<runtime 名>/dependencies/pnpm/bin/pnpm.mjs install
```

（runtime 目录名以实际为准，如 `dsh-primary-runtime`。）或联网时用系统 `npm install`。

依赖清单：

| 包 | 版本要求 |
|---|---|
| `dingtalk-stream` | ^2.1.5（任意 2.x） |
| `@deepseek-ai/schemastery` | **必须与该设备 DSH 自带版本完全一致**（本机为 3.19.0） |

版本不一致会导致插件加载失败（fiber 起不来）。查看本设备 DSH 版本：
DSH 安装目录 `app.asar/dsh/node_modules/@deepseek-ai/schemastery/package.json`。

## 4. 配置

DSH 插件设置页（钉钉机器人卡片）填写：

- 开关 `enabled`
- `clientId` / `clientSecret`（企业内部应用机器人凭证，跨设备通用）
- 路由表：`会话cid=工作区绝对路径`，每行一条
- `defaultWorkspace`、`allowedStaffIds`（白名单，留空=不限制）等

配置即时生效（连接类配置自动重连流客户端）。

## 5. 注意事项

- **同一钉钉应用凭证只在一台设备上跑**：Stream 模式多客户端连接时消息分发不可控
  （可能重复回复或会话分裂），请勿双开。
- 会话恢复映射存于各设备本地 `~/.dsh/dingtalk-bot-state.json`，不跨设备同步；
  换设备后首个消息会按映射缺失新建会话（正常行为）。
- 工作区路径是**设备本地路径**：换设备后路由表里的路径要改成新设备上的实际路径。
- 审批自动应答仅作用于机器人自己的会话；沙箱仍限制文件操作在配置工作区内。

## 6. 验证

群里 `@机器人 你好` → 收到回执与回复；GUI 侧边栏对应工作区项目下出现会话；
重启 DSH 后再发一条 → 会话延续不新建（控制台打印「已恢复会话」）。
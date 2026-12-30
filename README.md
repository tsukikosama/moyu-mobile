# Moyu Agent Mobile

配合桌面端 `moyu-app` 使用的独立手机客户端（基于 **Capacitor 7 + Vue 3 + Vite + TypeScript**），采用可扩展的模块化架构，方便后续持续接入更多桌面能力。

## 功能特性

- **三栏底部导航**：`工作台` / `工具箱` / `我的`（进入具体会话或独立子模块时自动隐藏底部栏，保证视野完整）
- **扫码配对 & 手动配对**：支持扫描电脑端二维码，或输入局域网 / Tailscale IP + 6 位数字配对码
- **多电脑记忆与自动重连**：持久化保存已授权主机，重启 App 或回到前台自动重连
- **完整移动端对话体验**：Markdown 渲染、暗色代码块一键复制、流式输出、智能贴底滚动
- **任务审批与控制**：支持批准计划、要求修改、澄清回复、停止当前调用、验收通过、取消任务
- **主题切换**：支持 `跟随系统` / `浅色` / `深色`，同步适配 Android 原生状态栏

## 扩展新模块指南

1. 在 `src/modules/` 下新建模块组件（例如 `src/modules/IdeaVault.vue`）。
2. 在 `src/modules/registry.ts` 的 `mobileModules` 数组中注册该模块（设置 `status: 'ready'` 与 `component`）。
3. 如需与桌面端 `mobileServer.ts` 通信，直接复用通用消息总线：
   ```ts
   import { onRawMessage, sendRaw } from '@/services/wsClient'

   const off = onRawMessage('idea:list', (msg) => {
     // 处理桌面端推送
   })
   sendRaw('idea:add', { text: '新的灵感' })
   ```
4. 可在桌面端 `GET /api/ping` 与 `state` 同步载荷中的 `capabilities` 数组声明能力，手机端模块可通过 `requiresCapability` 自动判断是否可用。

## 自动更新机制

- 每次推送到 `main` 分支时，GitHub Actions 会自动将 `package.json` 的 `version` 与 `github.run_number` 写入 App 与 Android `versionName` / `versionCode`，并同时发布 `Moyu-Agent.apk` 与 `version.json` 到 GitHub Releases (`latest`)。
- App 启动时会自动静默检测最新版本；也可以在 **「我的 → 检查更新」** 手动触发。
- 发现新版本后，Android 端支持**应用内下载（显示实时进度）并自动拉起系统安装器**覆盖安装（首次安装需允许「安装未知应用」权限）。
- 发布正式大/小版本时，只需修改 `package.json` 中的 `"version"` 字段并推送即可。

## 快速开发预览

```bash
pnpm install
pnpm dev
```

## 构建 Android APK

### 方式一：GitHub Actions 自动出包（推荐）

推送到 `main` 后会自动构建并发布直链 APK 至 GitHub Releases：

- 直链下载：https://github.com/tsukikosama/moyu-mobile/releases/latest/download/Moyu-Agent.apk

#### 配置固定签名（支持覆盖安装）

在 GitHub 仓库的 `Settings → Secrets and variables → Actions` 中配置以下 4 个 Secrets 后，CI 会自动改用固定签名构建 Release APK，后续版本可直接覆盖安装并保留本地数据：

- `ANDROID_KEYSTORE_BASE64`：keystore 文件的 Base64 内容
- `ANDROID_KEYSTORE_PASSWORD`：keystore 密码
- `ANDROID_KEY_ALIAS`：密钥别名（alias）
- `ANDROID_KEY_PASSWORD`：密钥密码

> 若 4 个 Secrets 均未配置，CI 会回退为 `assembleDebug` 并在日志中发出警告（不同构建间签名不一致，无法覆盖安装）；若只配置了部分 Secrets，CI 会直接报错终止。

本地如需打带固定签名的 Release 包，可在 `android/keystore.properties`（已被 `.gitignore` 忽略）中填写 `storeFile`、`storePassword`、`keyAlias`、`keyPassword`。

### 方式二：本地使用 Android Studio 构建

```bash
pnpm cap:sync
pnpm android:open
```

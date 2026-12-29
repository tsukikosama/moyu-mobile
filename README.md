# Moyu Agent Mobile

配合桌面端 `moyu-app` Agent 工作台使用的独立手机客户端（基于 **Capacitor 7 + Vue 3 + Vite + TypeScript**）。

## 功能特性

- **扫码配对 & 手动配对**：支持扫描电脑端二维码，或输入局域网/Tailscale IP + 6 位数字配对码
- **多电脑记忆与自动重连**：持久化保存已授权主机，重启 App 或回到前台自动重连
- **完整移动端对话体验**：Markdown 渲染、代码块一键复制、流式输出、智能贴底滚动
- **任务审批与控制**：支持批准计划、要求修改、澄清回复、停止当前调用、验收通过、取消任务
- **工作空间与历史筛选**：按工作空间切换、搜索会话、按全部/对话/任务筛选

## 快速开发预览

```bash
pnpm install
pnpm dev
```

打开浏览器访问控制台提示的地址（或手机同局域网访问）。

## 连接电脑端 `moyu-app`

1. 在电脑端打开 **Moyu App → Agent 工作台 → 手机访问**。
2. 选择监听网卡（局域网 Wi-Fi 或 Tailscale 网卡），点击 **开启手机访问**。
3. 在手机 App 中点击 **扫码连接** 或 **手动配对**（输入地址与 6 位配对码）。
4. 核对两端设备码，在电脑端点击 **允许访问**。

> 授权后的设备会持久化保存在电脑端，重启服务后仍可自动重连，直到手动点击「撤销授权」。

## 构建 Android APK

### 方式一：GitHub Actions 自动出包（推荐）

将本目录推送到 GitHub 仓库后，在 **Actions → Build Android APK** 页面即可自动构建并下载 `moyu-agent-debug-apk`。

### 方式二：本地使用 Android Studio 构建

确保已安装 Android Studio 与 Android SDK，然后执行：

```bash
pnpm cap:sync
pnpm android:open
```

在 Android Studio 中点击 **Build → Build Bundle(s) / APK(s) → Build APK(s)**。

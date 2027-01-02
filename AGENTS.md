# AGENTS.md

## 项目定位与术语约定

- **手机 App / app / 移动端**：指当前仓库 `D:\front\moyu-mobile`（Capacitor 7 + Vue 3 + Vite + TypeScript，Android 客户端）。
- **桌面端 / PC 端 / 服务端**：指同级独立仓库 `D:\front\moyu-app`（Electron 桌面应用），其中 `src/main/services/mobileServer.ts` 提供手机端连接的 HTTP/WebSocket 协议服务（`/api/ping`、`/api/upload`、`/ws`）。

## 开发约束

1. 手机端 UI、交互、原生能力（Capacitor 插件）与 Android 打包配置均在当前仓库修改。
2. 如需新增或调整与桌面端的通信协议，需同步确认或修改 `D:\front\moyu-app\src\main\services\mobileServer.ts` 与 `D:\front\moyu-app\src\shared\agentMobile.ts`。
3. 新增业务模块放在 `src/modules/` 下，并在 `src/modules/registry.ts` 中注册。

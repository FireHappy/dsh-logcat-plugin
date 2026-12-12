# dsh-logcat-plugin

DSH 插件：把 Android Logcat 作为面板集成进 DeepSeek Harness（Electron + React WebView 架构）。

## 架构

- `crates/logcat-core/` — Rust 日志核：`adb devices -l` 设备发现、`adb logcat -v threadtime` 流式读取与解析、级别/pid 过滤，逐行输出 NDJSON。
- `lib/index.js` — DSH 宿主：spawn 日志核、注册 `/remote/logcat/*` 路由与 WebSocket 转发、注册 Logcat 面板。
- `lib/client.js` — 面板入口（React 面板：设备选择、级别、过滤框、虚拟列表、暂停/跟随/清空，M1 已实现）。
- `src/features/logcat/` — 从 OpenIDEA（Apache-2.0）移植的纯逻辑：AS 同形过滤语法、行模型、历史记录。

## 构建

```sh
cargo build --release --manifest-path crates/logcat-core/Cargo.toml
```

## 状态

- [x] Rust 日志核（devices / stream / clear，真机 Station3 压测 ~50k 行/s）
- [x] 宿主路由 + WS 转发 + `requestRejection` 鉴权门（M0 通道已验证，DEV-001/002）
- [x] Logcat 面板 UI（M1：右侧栏 Tab + 列头/紧凑工具栏 + 虚拟列表）

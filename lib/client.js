/**
 * dsh-logcat-plugin — 客户端（浏览器侧）入口的最小加载占位。
 *
 * 为什么现在就要有这个文件：`package.json` 的 `exports["./client"]` 已指向
 * `./lib/client.js`，DSH 装载插件时会尝试解析客户端入口；文件缺失会让插件
 * 安装/装载失败。本文件只声明一个空的 cordis 客户端插件（不注册任何 slot/UI）。
 *
 * 真正的 Logcat 面板（状态栏入口、日志表格、过滤/暂停/清空）属于 V1-A，
 * 接入前保持本占位不动。导出形状与 profile 内 `dsh-better-sidebar/lib/client.js`
 * 的 `__ModuleLoader__.load({ id, factory })` 外壳一致。
 *
 * V1-A 面板接入前的最小加载占位。
 */
window.__ModuleLoader__.load({
  id: 'dsh-logcat-plugin',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    // 空实现：V1-A 之前不注册任何 UI。
    const apply = () => {}
    const inject = []
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})

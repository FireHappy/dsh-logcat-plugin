# 日志缓存系统设计（对标 Android Studio Logcat）

> 关联：[sidecar-contract.md](sidecar-contract.md)、[requirements.md](requirements.md)。
> 设计范围：面板侧日志缓存（raw/view 双层）、容量淘汰、序号审计、过滤与暂停语义；对标 Android Studio Logcat 的缓存模型。

## 1. 背景与问题

日志面板曾出现「过滤后可见行数自己变少、最顶上一行消失且往上滚也回不来」的现象。
合法减少路径通常只有清空 / `cleared` 帧 / 超过容量上限，因此缓存设计需要同时解决三件事：

1. **数据归属清楚**：完整原始日志与过滤上屏结果是两层，切过滤不应破坏原始缓冲。
2. **容量可预期**：按字节预算淘汰最旧行，另设行数安全上限，内存不随运行时间无限涨。
3. **丢行可定位**：流协议带帧级 `seq`，客户端记录缺口/替换/截断等路径，便于现场取证。

## 2. Android Studio Logcat 的做法（源码取证）

源码：AOSP `platform/tools/adt/idea` → `logcat/` 模块（分支 `mirror-goog-studio-main`）。
引用文件均在该模块下 `logcat/src/com/android/tools/idea/logcat/`。

### 2.1 数据流

```
adb logcat ──► LogcatService.readLogcat()（流）──► LogcatMessageAssembler（组包/长行合并）
   ──► MessageProcessor（过滤 + 批量）──► LogcatPresenter.appendMessages（上下文守卫）
   ──► DocumentAppender（写入编辑器 Document，循环文本缓冲）
   └──► MessageBacklog（原始消息环形队列，供换格式/过滤时重渲染）
```

### 2.2 容量单位是**字节**，不是行数

- `settings/AndroidLogcatSettings.kt`：`DEFAULT_BUFFER_SIZE = 1024 * 1024`（1 MiB），
  用户可在 Settings → Tools → Logcat 调 `bufferSize`；**同一个值**同时用于三处：
  - `DocumentAppender.setMaxDocumentSize(bufferSize)`（渲染文本上限）
  - `MessageBacklog(maxSize)`（原始消息上限）
  - 隐形模式的临时文件上限（见 2.6）
- `messages/DocumentAppender.kt`：超限时按**行边界**从头删除
  （`lastIndexOf('\n', offset) + 1` 后 `deleteString(0, ...)`），从不切半行。
- `messages/MessageBacklog.kt`：`ArrayDeque<LogcatMessage>` 按 `message.length` 字节
  累计，超限 `removeFirst()`；注释明确目的——**保留足够多的原始消息用于过滤/格式化重渲染**，
  保证 backlog 行数 ≥ 当前显示行数。

### 2.3 渲染缓冲与原始缓冲双层分离

- **Document**：渲染真相（分类着色、超链接 RangeMarker、折叠）。滚动/选择/复制直接走编辑器。
- **Backlog**：格式化选项/过滤条件变化时，从原始消息**重新渲染**（`reloadMessages()`，
  `LogcatMainPanel.kt:714-717`），Document 只做裁剪不复用。
- 行级 `seq` 不存在——AS 用 Document 文本连续性 + RangeMarker 有效性兜底。

### 2.4 批量与背压

- `messages/MessageProcessor.kt`：`Channel<List<LogcatMessage>>(CHANNEL_CAPACITY = 10)`；
  攒批条件：channel 空闲、`MAX_TIME_PER_BATCH_MS = 100` 到点、或超过
  `StudioFlags.LOGCAT_MAX_MESSAGES_PER_BATCH`；每批量提交走 EDT。
- 慢消费者：UI 线程阻塞时靠 channel 上限自然背压（不丢，只是延迟）。

### 2.5 设备上下文守卫（防跨设备混流）

- `LogcatMainPanel.kt:644-653`：每次 append 前比较
  `deviceComboBox.item != context` 则**整批丢弃**；`context` 在切换设备时更新，
  旧设备在途的批次不会混进新面板。

### 2.6 暂停 / 恢复 / 隐形

- **暂停 = 停止采集**：`pauseLogcat()` 经事件通道取消 `logcatServiceJob` 并显示横幅
  （`LogcatMainPanel.kt:316,794-798`）；**恢复 = 重启采集**（`restartLogcat()`，
  重新 `StartLogcat`）。AS 不追平暂停期间的数据——依赖**设备端 logcat ring buffer**
  在重启后重放（见 2.8），设备缓冲溢出则自然损失。
- **隐形模式（Memory Saver）**：面板不可见时，消息写到**滚动临时文件**
  （`util/MessagesFile.kt`：2 个文件轮换，总量 ≤ 2×maxSize），面板内存（Document/backlog）
  清空（`enterInvisibleMode()`，`LogcatMainPanel.kt:816-824`）；面板重新可见时读回文件并
  `processMessages` 重新灌入（`util/LogcatEvent.kt` `consume()`）。

### 2.7 采集命令与增量语义

`service/LogcatServiceImpl.kt:60-103`：

- `logcat -v long`（API ≥ N 加 `-v epoch`）；
- `maxHistoryEntries < MAX` 时：`duration == ZERO` → `-t <n>`（初始尾部 n 行），
  否则 `-T <n>`（按时长标记起点）；`duration == ZERO` 且无上限 → `-d`（快照）；
- 默认 `readLogcat(device, duration = INFINITE, maxHistoryEntries = MAX)`（`devices/Device.kt:181-184`）：
  **持续流**，初始打印设备缓冲区全部可读内容（`logcat` 默认行为）；
- `clearLogcat` = `logcat -c`（API 26 跳过，见 `clearMessageView` 注释）。

### 2.8 历史数据来源：AS 不自持历史，上游就是设备 logd

**AS 没有自己的日志历史库**。

- 历史行文只来自设备端 `logd` 的环形缓冲（`logcat -b main/system/crash ...`，大小由设备
  logd 配置决定，通常每 buffer 几百 KB 到 1–2 MB，可用 `logcat -G` 查看/调整）。
  `-t/-T/-d` 都只是从这块 ring 取数据的不同姿势。
- AS 自己的内存缓存（Document + MessageBacklog，默认 1 MiB）只服务于**渲染、过滤、重排、
  格式化重放**，不承担"补历史"职责；隐形模式落盘也只是内存的临时换出，不是持久化。
  - 每个 Logcat 面板实例各有一份 `MessageBacklog`（原始消息，按字节 1 MiB 循环）和
    `DocumentAppender`（文档文本同样 1 MiB），面板关闭即释放——这就是"每页独立缓存"；
  - 但**过滤结果不是独立缓存**：`applyFilter()` 只重设 `messageProcessor.logcatFilter` 并
    `reloadMessages()`，后者把 backlog 的**原始行**重新过滤渲染进文档；所以过滤视图里的
    旧行同样会随文档/backlog 循环被移除（`LogcatMainPanel.kt:300,312,681-683,691-717`）。
- 因此 AS 敢把「暂停」做成**停采集**：暂停期间设备 logd 继续滚动，恢复时重新
  `logcat` 从 ring 里把仍在的部分补上来；ring 溢出部分直接接受丢失。
- 对本项目的启示：本插件的**上游同样是设备 logd**（`logcat-core stream` 只是转发）。
  本地缓存定位为"渲染 + 短时间回看 + 审计"，而不是长期日志库；长期保留用户的
  正确工具是设备侧 `logcat -G` 调大 ring 或导出文件，而不是插件内存。

### 2.9 切换设备 / 清空

- 切设备：`startLogcat()` 先清 Document + 清 backlog，再起新流（`LogcatMainPanel.kt:909-912`）。
- 清空：设备侧 `logcat -c` + 本地清 Document/backlog（`clearMessageView()`）。

## 3. 对照结论

| 维度 | AS Logcat | 本插件当前实现 | 影响 |
|---|---|---|---|
| 容量度量 | 字节（默认 1 MiB，可配） | 字节（raw/view 各 1 MiB；行数 10000 仅安全上限） | 已对齐；暂无用户可配 |
| 存储归属 | 面板独占；同一设备多面板各自一份 | 每页签各自一份 raw；上游流与 WS 按 serial 共享 | 同设备多页签不重复拉 adb 流 |
| 原始/渲染分离 | backlog + document 双层 | raw + view 双层 | 编辑过滤不删 raw 行、确定提交覆盖删除 view |
| 序号审计 | 无行号（依赖 Document） | 帧级 seq + 客户端审计垫片 | 可记录缺口/截断/清空等路径；自动校验与缺口条留后续 |
| 批量 | channel 10，≤100ms/批 | 50ms 或 500 行 flush，单帧 ≤1000 行；客户端 120ms 合帧 `setTabs` | 相当 |
| 背压 | channel 阻塞 | `bufferedAmount > 4MiB` 丢帧 + dropped | 已有丢弃计数（流级） |
| 跨设备守卫 | 有（batch context） | 每页签绑 serial，无混流风险 | 无此问题 |
| 暂停语义 | 停采集，设备 ring 承载 | 继续收行到客户端 ref 缓冲，恢复时合并 | 暂停期间内存受预算约束；不依赖设备 ring |
| 隐形/不可见 | 落盘（2 文件滚动），内存清空 | 无（页签切走仍占内存，受 1 MiB 预算约束） | 同设备多页签内存可控但未落盘 |
| 断连重连 | 重起采集 | WS 退避重连 + 本地保留 + backfill 只在本地为空时 | 基本够用；断连缺口由审计垫片记录 |

## 4. 设计目标 / 非目标

**目标**

1. **raw 是唯一全量来源**：完整原始日志按页签保存在 `tab.lines`，过滤与显示从 raw 派生；切过滤不丢 raw。
2. **容量按字节预算**：raw 与 view 各 1 MiB（与 AS 默认值同量级），满额丢最旧行；另设 10000 行安全上限；追加与裁剪保持简单可测。
3. **过滤视图增量维护**：`createViewStore` 持有上屏行缓存；编辑过滤只改可见性，确定过滤才删除不命中行。
4. **可观测审计**：`createAudit` 计数 hello/帧/行/缺口/backfill/替换/截断/清空/暂停追加，`seq` 跳号时在控制台 warn，现场可查 `window.__logcatAudit`。
5. **性能与内存可控**：120ms 合同帧更新、暂停缓冲放 ref 不触发 React 渲染、同 serial 多页签共用一条 WS。

**非目标**

- 不做 AS 那样的编辑器 Document 渲染（表格虚拟滚动已足够；文本编辑能力不需要）。
- 不替用户把日志持久化到项目目录（导出为文件另行设计）。
- 不把设备端 logd 当成本地缓存的一部分；本地缓存不承诺长期历史。
- 不要求当前实现逐行对齐 AS 的过滤/暂停/隐形落盘机制（后续按需演进）。

## 5. 现行架构

### 5.1 分层

```
采集层  logcat-core stream（逐行 NDJSON）
          └─ 宿主 StreamHub(serial)：每行分配 seq → 50ms/500 行 flush → WS lines
                                     └─ hello{latestSeq, backfill ≤2000 行}
传输层  浏览器侧 sharedStreams：同一 serial 的多个页签共用一条 WS（模块级订阅池）
          · 迟到订阅者补发缓存 hello/backfill；最后一个退订才关闭 WS
数据层  每页签 raw：tab.lines（完整原始行，_id 稳定递增）
          · 预算：1 MiB 字节 + 10000 行安全上限，超出从最旧丢
          · 审计：createAudit() 校验帧 seq、统计各丢行/截断路径
视图层  activeTab 的 createViewStore()：过滤生效时物化 view（1 MiB 独立预算）
          · 渲染 = view 投影（虚拟窗口 windowRange）
          · 无过滤时 view 不物化，显示 = raw 尾部投影
```

### 5.2 容量与淘汰

- 预算单位：**字节**（`estimateLineBytes` 按行字段字符数近似），raw 与 view 各 1 MiB；
  超过字节预算或 10000 行安全上限时从最旧行淘汰（`trimLinesToBytes(truncateLines(lines))`）。
- 过滤关闭后 view 保留（供下一次收紧/放宽恢复），但同样受 1 MiB 预算约束。
- 与 AS 的差异：AS 的 1 MiB 是文档字符数；这里是 JSON 数据层的近似字节预算（行更重，
  实际保留行数略少于 AS 的纯文本口径），以对齐「预算 = AS 默认值」为先。

### 5.3 序号与审计（定位「丢一行」）

- 宿主 `StreamHub` 为每行分配累计序号；`lines` 帧的 `seq` 是**该帧最后一行**的累计行号。
- 客户端收到帧时按 `seq > lastSeq + count` 判定缺口并累计计数，`console.warn` 输出
  `[logcat-audit] seq 缺口`；清空/重置时重置基线，避免清空后的首帧被误报。
- 审计垫片只记录、不改变渲染行为：计数 hello/frames/lines/gaps/backfills/replaces/
  truncates/cleared/pausedAppends；`window.__logcatAudit.describe()` / `.snapshot()` 可现场取证。
- 「上限截断」是常态淘汰，只计数、不逐帧刷 console。自动校验缺口条/重连追平留后续演进。

### 5.4 暂停/恢复

- 暂停只冻结视图渲染；收到的行进入每页签的 `createPausedBuffer` ref 缓冲（分块数组，
  到 1.1 倍上限才压平裁剪，摊还每行 O(1)），不触发 `setTabs`/React 状态更新。
- 恢复时一次性把缓冲合并进 `tab.lines`（同样按 raw 预算裁剪），不展示「丢弃 N 行」提示。
- 该语义与 AS 的「暂停 = 停采集」不同：当前实现保证暂停期间数据尽量不丢且内存有界，
  也不依赖设备 logd ring 的重放；后续如改停采集+`--since` 追平另行设计。

### 5.5 断连与重连

- raw 缓存不随 WS 断开清空；重连 hello 只在本页签本地为空（无行/pending/合帧/暂停缓冲）
  时用 `backfill` 填充，保留已收行，避免重复回放。
- `reset` 会清空宿主尾缓冲与本地列表并重启核（不带 `--since`，从设备缓冲从头重读）；
  `cleared` 帧清空该流对应页签的行、pending、暂停缓冲与 dropped 计数。
- WS 退避重连与 15 秒自动重试由共享流统一处理；`host:port` 掉线在 WS 升级前先尝试
  `adb connect` 自愈。

### 5.6 内存与不可见

- 同 serial 多页签共享一条 WS 与宿主上游流，但各自持有 raw/view 缓存（各 1 MiB 上限）。
- 页签不可见（切到别的页签）时视图组件卸载、渲染内存释放；raw 缓存继续保留（受预算约束）。
- 暂不做 AS 式隐形落盘（临时文件换出）；列为后续可选方向。

### 5.7 生命周期与清理

- 页签删除 / 面板卸载即释放该页签 raw、view、暂停缓冲与订阅。
- 清空按钮 / `cleared` 帧清空对应 raw 与视图缓存；切换设备/标签按面板逻辑重置对应缓存与订阅。
- 宿主 hub 以 serial 为键；最后一个 WS 订阅者离开即停止 hub 并从 Map 移除。

## 6. 过滤与缓存语义

- 过滤在客户端内存缓冲上执行，不重启 adb 流；过滤条件变化不清 raw。
- **编辑中**（过滤输入变化）：只改可见性——收紧只隐藏，放宽从 view 页面缓存恢复，raw
  只补充「从未进入过 view」的新命中行；两个有序序列按 `_id` 合并，不整体重建。
- **过滤确定**（过滤框回车或失焦）：用过滤结果覆盖 view、删除不命中行，页面缓存回到
  「所见即所存」；此后放宽只从 raw 补（raw 已淘汰则丢失）。
- 非法 `level:` / `pid:` 值直接忽略该词（避免匹配恒假、确定时误清缓存）；未知 `key:value`
  当普通文本；表达式未解析出任何有效词时不覆盖删除缓存。
- 无过滤（级别全开且无关键词）时 view 不物化，显示 = raw 尾部投影。

## 7. 设计决策

1. **容量与清理**：raw 与 view 各 1 MiB 字节预算、独立淘汰；raw 淘汰不联动 view；
   view 只在过滤生效时物化；缓存随页签/面板生命周期或清空动作清理。
2. **过滤两档语义**：编辑不改缓存行，确定覆盖删除；按 `_id` 合并保持顺序稳定。
3. **安全兜底**：非法 `level:`/`pid:` 忽略；无有效词不覆盖删除，避免误清缓存。
4. **审计先行**：先保留轻量计数与日志定位丢行，不引入重型状态管理；缺口 UI 与自动
   校验作为后续演进。
5. **暂停语义**：当前为「冻结渲染 + ref 缓冲」，与 AS 的停采集不同；以客户端内存预算
   为边界，保证恢复确定性与实现简单。
6. **历史来源**：本地缓存只服务渲染/过滤/短时回看/审计；长期历史依赖设备 logd ring
   与导出文件。

**后续可选方向（当前未实现）**

- 单源按 serial 共享的 LogStore（多页签共享一份 raw 数据、view 投影）；
- 暂停=取消订阅 + `--since` 时间点追平（对标 AS，重复按 seq 去重）；
- 缺口横幅与自动校验；
- 不可见页签隐形落盘（对标 AS MessagesFile）。

## 8. 引用（AS 源码，googlesource 同路径）

- `logcat/logcat/src/com/android/tools/idea/logcat/settings/AndroidLogcatSettings.kt`（默认 1 MiB、可配）
- `.../messages/DocumentAppender.kt`（按行裁剪、循环文本缓冲）
- `.../messages/MessageBacklog.kt`（字节环形、供重渲染）
- `.../messages/MessageProcessor.kt`（channel 10、100ms 批量、过滤前置）
- `.../service/LogcatServiceImpl.kt`（`-v long/-v epoch`、`-t/-T/-d`、`logcat -c`）
- `.../devices/Device.kt:181-184`（默认流式参数）
- `.../LogcatMainPanel.kt`（上下文守卫、pause/restart、隐形模式、切换/清空）
- `.../util/LogcatEvent.kt` + `.../util/MessagesFile.kt`（不可见落盘回灌）
- 源码入口：`https://android.googlesource.com/platform/tools/adt/idea/+/refs/heads/mirror-goog-studio-main/logcat/`

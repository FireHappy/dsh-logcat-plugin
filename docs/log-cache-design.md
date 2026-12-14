# 日志缓存系统设计（对标 Android Studio Logcat）

> 任务：`agent-workflow/tasks/docs/current/DEV-004.md`
> 状态：**草案 v0.1（待用户拍板）** · 2026-12-14
> 关联：DEV-003（M1 面板 v0.6.0）、`docs/sidecar-contract.md`、`docs/requirements.md`

## 1. 背景与症状

M1 面板（v0.6.0）上线后，用户报告两个现象：

1. **行数会自己变**：过滤 `process:com.rokid.Naboo` 时可见 100 行，一秒后变 99 行；
   用户确认「最顶上一行（最旧那条）消失，往上滚也回不来、不会自动恢复」——是**真丢行**，不是过滤。
2. 用户判断「多标签/多过滤共用了缓存」，要求**整体设计日志缓存系统**，并先参考
   Android Studio（AS）怎么做；节奏定为**先出设计文档**。

当前实现的事实（M1）：

| 项 | 现状 | 位置 |
|---|---|---|
| 行存储 | **每个标签（Tab）各持一份** `tab.lines` | `lib/client.js:352` 起 |
| 行上限 | 每标签 10,000 行，超限丢最旧 | `lib/client.js:35`、`truncateLines` `:478-486` |
| 追加方式 | `truncateLines(previous.lines.concat(incoming))`——**每批复制整个数组** | `lib/client.js:1236` |
| 共享部分 | 仅有按 `serial` 的 adb 流（fanout）；数据本身不共享 | `src/features/logcat/stream.js` |
| 宿主尾缓冲 | 每 serial 最近 2000 行，仅用于 hello backfill | `src/features/logcat/protocol.js:13-14` |
| backfill | 仅当首次连接、本地为空时**替换**写入 | `lib/client.js:1212-1222` |
| 每帧序号 | 有，但是**帧级**：`lines` 帧带 `seq`（该帧最后一行序号），行本身不带 | `stream.js:165-183` |
| 缺口检测 | 无（客户端从未比对 `seq`） | `lib/client.js` 无 |
| 暂停 | 客户端冻结渲染，数据继续进 `pending` | `lib/client.js:1236-1240` |
| 设备切换 | 清 `lines`/`pending`，静默重连 | `lib/client.js:1644` |

**丢行路径未能从代码闭合**：`lines` 减少的合法路径只有清空按钮 / `cleared` 帧 / 超上限，
用户未碰清空、行数远未到 1 万，`cleared` 帧也没有。这正是要引入**序号审计**的原因——
让下一次丢行在 UI 上可定位（帧级 `seq` 已具备，客户端按
`frame.seq === lastSeq + frame.lines.length` 校验即可）。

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
  在重启后重放（见 2.7），设备缓冲溢出则自然损失。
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

这一点值得单独说明（用户 2026-12-14 指出）：**AS 没有自己的日志历史库**。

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
- 对本项目的启示：我们的**上游同样是设备 logd**（`logcat-core stream` 只是转发）。
  本地缓存应定位为"渲染 + 短时间回看 + 审计"，而不是长期日志库；长期保留用户的
  正确工具是设备侧 `logcat -G` 调大 ring 或导出文件，而不是插件内存。

### 2.8 切换设备 / 清空

- 切设备：`startLogcat()` 先清 Document + 清 backlog，再起新流（`LogcatMainPanel.kt:909-912`）。
- 清空：设备侧 `logcat -c` + 本地清 Document/backlog（`clearMessageView()`）。

## 3. 对照结论

| 维度 | AS Logcat | 我们（M1） | 影响 |
|---|---|---|---|
| 容量度量 | 字节（默认 1 MiB，可配） | 字节（raw/view 各 1 MiB；行数 10k 仅安全上限） | 已对齐；暂无用户可配 |
| 存储归属 | 面板独占；同一设备多面板各自一份 | 标签各一份 | 同设备多标签重复存；但**不会**导致丢行 |
| 原始/渲染分离 | backlog + document 双层 | raw + view 双层（DEV-006） | 编辑过滤不删行、确定提交覆盖删除 |
| 序号审计 | 无行号（依赖 Document） | 帧级 seq + 审计仪表（DEV-005） | 已可导出审计记录；自动校验留 V1-B |
| 批量 | channel 10，≤100ms/批 | 50ms flush，帧 ≤1000 行 | 相当 |
| 背压 | channel 阻塞 | `bufferedAmount > 4MiB` 丢帧 + dropped | 我们已有丢弃计数（流级） |
| 跨设备守卫 | 有（batch context） | 每标签绑 serial，无混流风险 | 我们无此问题 |
| 暂停语义 | 停采集，设备 ring 承载 | 继续缓存到客户端 | 我们内存随暂停增长；AS 不涨 |
| 隐形/不可见 | 落盘（2 文件滚动），内存清空 | 无（标签切走仍占内存） | 长期开着多标签内存偏大 |
| 断连重连 | 重起采集 | WS 重连 + 本地保留 + backfill 只在空时 | 基本够用，但缺口不可知 |

## 4. 设计目标 / 非目标

**目标**

1. 单设备一份**日志数据源**，标签只做视图（过滤/级别/暂停/滚动），切标签不复制数据、不丢行。
2. 容量按**字节**预算（默认 1 MiB/设备，固定；§9 决策），满额丢最旧行，追加均摊 O(1)。
3. **seq 审计**：每行带单调序号，帧级校验，缺口在 UI 可见（黄条 + 缺口区间 + 日志）。
4. 暂停/恢复语义明确且**可恢复缺口**：优先「暂停=停采集 + `-T` 时间点追平」，
   设备 ring 溢出部分以系统提示标明丢失。
5. 内存可控：同设备多标签共享一份；不可见/后台时可选落盘（P2）。

**非目标**

- 不做 AS 那样的编辑器 Document 渲染（我们的表格虚拟滚动已足够；文本编辑能力不需要）。
- 不替用户把日志持久化到项目目录（导出为文件另行设计）。
- 不改变 `logcat-core` 流式协议的主干（只加 `--since` 能力）。

## 5. 新架构

### 5.1 分层

```
采集层  logcat-core stream ──► hub(serial) 每行分配 seq ──► flush(50ms/1000行) ──► WS lines
                                                      └── hello{latestSeq, backfill}
数据层  客户端 LogStore（每 serial 一份）
          · 分段环形：segments: Entry[][]，写指针追加；超预算从最旧段淘汰
          · Entry = { seq, _id, time, pid, tid, tag, msg, level, app, raw }
          · 审计：frames 校验 seq 连续性；store 维护 lastSeq/gaps
视图层  Tab = View { serial, levels, filterText, paused, follow, scroll }
          · 渲染 = view × store 投影（虚拟窗口 windowRange）
          · useSyncExternalStore 订阅 store 版本号（10-16fps 合并）
宿主    hub per serial 仅保留 backfill 尾（2000 行）；新连接 hello 带 latestSeq
```

关键点：**Tab 不再拥有 lines**；`lines` 移到 `stores.get(serial)`。同设备多标签共享；
不同设备各自预算。标签切换 = 改 `activeTabId`，无数据复制。

### 5.2 容量与淘汰

- 预算单位：**字节**（`48 + 2×各字段字符数` 近似，与 AS 的文本口径同量级）；
  **默认 1 MiB/设备，固定**（§9 决策，对齐 AS；比早期 4/8 MiB 建议更保守，因为本地
  缓存只保证过滤/回看的短窗口，长历史交给设备 logd、`logcat -G` 与导出）。用户可配留 V1.7。
- 淘汰：写满一段（如 512 行/段）封段；超预算时整段丢最旧段，记录 `droppedLines`。
- 行数上限只用于 UI 显示与虚拟窗口，不再作为唯一容量控制。
- 与 AS 的差异：AS 1 MiB 是「文档字符数」；我们 1 MiB 是 JSON 数据层预算（行更重，
  实际保留行数略少于 AS 的纯文本口径），以对齐「预算 = AS 默认值」为先。

### 5.3 序号与审计（解决「丢一行」）

- hub 已为每行分配 seq（`stream.js:231-235`）；`lines` 帧的 `seq` = 帧内最后一行。
- 客户端收到帧时校验：`expected = lastFrameSeq + lines.length`；
  若 `frame.seq !== expected`：
  - `frame.seq < expected` → 重复/回退（重连 backfill 重复），按 seq 去重；
  - `frame.seq > expected` → **缺口** `[lastFrameSeq+1, frame.seq-lines.length]`，写入 `store.gaps`。
- UI：表头上方黄色条 `⚠ 日志缺口 N 行（12:34:56.100–12:34:56.420）`，点击定位；
  console 打 `[logcat] gap` 便于录制日志。
- 这条审计同时给 2 号问题兜底：若 seq 连续，则「100→99」必是视图/过滤层问题，
  可直接排除采集层；若是跳号，缺口区间即为证据。

### 5.4 暂停/恢复（对标 AS，修复「暂停期间内存涨、恢复后不确定」）

> **推荐方案 A（AS 同款 + 追平增强）**：暂停 = 取消 WS 订阅（hub 无订阅者即停核，省 adb 连接）；
> 恢复 = 重新订阅，hub 用**上次时间戳**作为 `-T '<time>'` 起点重启核（设备 ring 内数据重放）；
> 客户端按 `latestSeq` 与新行做去重/缺口判断；设备 ring 之外的丢失以缺口条提示。
>
> **备选方案 B（现状）**：暂停仅冻结渲染，数据继续缓存在客户端到预算上限；
> 恢复时直接释放 pending。优点：暂停期间数据不丢（未超预算时）、实现不动服务端；
> 缺点：内存持续涨；恢复瞬间大量行涌入。
>
> 决策点见 §9。

### 5.5 断连与重连

- 数据层保留（store 不随 WS 断开清空）。
- 重连 hello：`latestSeq` 与本地 `lastFrameSeq` 比较，决定走「追平」还是「新会话」：
  - 宿主 backfill 仅覆盖最近 2000 行；缺口超过 backfill 时 UI 标记 `重连缺口可能不可见`。
- 设备拔出 → 该 serial 的 store 冻结（不清理），可重新插回继续；用户手动「清空」才清。

### 5.6 内存与不可见

- 同设备多标签共享 store，切标签零拷贝。
- 标签不可见（切到别的标签）时，视图组件卸载，渲染内存释放；store 继续收（受预算约束）。
- P2：若设备 long-lived 且面板切走，可对标 AS 的 MessagesFile 落盘（预算 2×）后清 store；
  先不做，列为后续。

### 5.7 生命周期与清理

- store 以 serial 为键，插件 fiber 释放时全清；`cleared` 帧清该 serial；`/clear` 路由同。
- 设备列表刷新不重建 store（按 serial 复用），避免「设备短暂消失」清历史。

## 6. 分步实施（建议 4 步，每步可独立验收）

### Step 1 — 序号审计垫片（小步，先让丢行可见）

- [ ] 客户端帧校验（§5.3）+ 顶部缺口横幅；harness 加缺口用例（造乱序/跳号帧）。
- [ ] 复现「100→99」：seq 连续 → 转 Step 2 定位视图/过滤；跳号 → 修采集/转发。
- 验收：人为丢帧能亮缺口条；正常流不误报。

### Step 2 — 单源 LogStore + 视图投影

- [ ] `lib/log-store.js`：分段环形、字节预算、seq、gaps、subscribe/version。
- [ ] `lib/client.js`：Tab 改为 View；渲染从 store 投影；删 `truncateLines/concat` 路径。
- [ ] 测试：store 单测（淘汰/预算/seq 去重/视图切换）；WS 帧不变。
- 验收：同设备两标签（不同过滤）同时打开，内存只增一份；切标签无丢行；1 万行仍流畅。

### Step 3 — 暂停追平 + 容量设置

- [ ] hub/核支持 `--since <time>`（核 map 到 `-T`）；pause=unsubscribe、resume=重订阅。
- [ ] 设置项：预算大小（4/8/16/32 MiB）；暂停行为说明。
- [ ] 缺口追平：恢复后按 lastTime 重放 + seq 去重。
- 验收：暂停 60s（设备 ring 未溢出）→ 恢复无缺口；溢出时缺口条可见。

### Step 4（P2，可选）— 隐形落盘

- 对标 AS MessagesFile：标签切走 N 分钟后落盘清内存，回来回灌。
- 验收：后台 10 分钟内存回落；回灌行数/内容一致（以 seq 校验）。

## 7. 风险与对策

| 风险 | 对策 |
|---|---|
| 改存储层引入新丢行 | Step 1 先上审计；每步 harness ≥ 现有 54 PASS + 新用例 |
| 字节预算与 UI 行数不一致 | 预算只控数据；行数由 store 计算；超 1 MiB 时表头「已丢 N 行」提示 |
| `-T` 在旧设备不可用（< API 21） | 降级：重新流式（缺口可接受，UI 标注）；本插件面向现代设备 |
| 多标签同设备并发写 store | 单例 store 按 serial 串行 append（事件循环天然串行），视图只读快照 |
| 暂停=停采集改变用户预期（当前暂停仍缓存） | 在设置/文档说明；默认 A，B 提供开关（`pauseMode: freeze|collection`） |

## 8. 验收标准（整体）

1. 同一设备开 3 个标签（过滤不同），内存占用 ≈ 1 份数据；切标签 0 丢失。
2. 持续 2000 行/s 压测 10 分钟：不崩、不卡、无 seq 缺口误报；预算满后仅丢最旧段。
3. 人为注入 gap（断开/跳过帧）：UI 缺口条出现且区间准确。
4. 暂停 60 秒（设备缓冲未溢出）恢复：无重复、无缺口。
5. harness 全 PASS；GUI 走查确认。

## 9. 已定决策（2026-12-14 老板拍板）

1. **暂停语义**：A 停采集 + 恢复后重启 `logcat -T` 追平（对标 AS；重复按 seq 去重）。
2. **默认预算**：1 MiB 固定，对齐 AS，不跟随设备 logd ring（设备 buff 是另一层，见 §2.8）。
3. **实施路线**：先 Step 1 审计（DEV-005）再 Step 2 单源 LogStore（DEV-006）。
4. **双缓存与清理时机**（DEV-006 细化）：
   - `rawStore`（全量）+ `viewStore`（过滤上屏）各 1 MiB 循环、独立淘汰；
     raw 淘汰**不联动** view，显示行只有 view 自身预算满才丢。
   - 缓存随页签存活：**关闭页签 / DSH 退出 / 清空按钮 / 切换设备** 才清；
     过滤条件变化不清缓存。
   - 过滤变化分两档：**编辑中只改可见性、不删缓存行**（收紧只隐藏，放宽从页面缓存
     恢复，raw 只补「从未进入过 view」的新命中行）；**过滤「确定」**（过滤框回车或
     失焦）时用过滤结果**覆盖 view、删除不命中行**，页面缓存回到“所见即所存”，此后
     放宽只从 raw 补（raw 已淘汰则确实丢失）。两有序序列按 `_id` 合并，**不整体
     重建**。非法 `level:`/`pid:` 值直接忽略该词（避免匹配恒假、确定时误清缓存）；
     红色表达式提示尚未实现，留 V1-B。
   - 无过滤时 view 不物化，显示 = raw 尾部投影（两层此时一致）。

> 实现前的位置：`lib/client.js` 原 `filtered = useMemo(applyFilter(...))` 每批全量重算，
> 缓存随 tab 状态被动截断；双缓存改造后由 `createViewStore()` 持有 view 增量状态，
> 生命周期跟随 React 组件（页签删除/面板卸载即释放）。见 DEV-006 账本。

## 10. 引用（AS 源码，googlesource 同路径）

- `logcat/logcat/src/com/android/tools/idea/logcat/settings/AndroidLogcatSettings.kt`（默认 1 MiB、可配）
- `.../messages/DocumentAppender.kt`（按行裁剪、循环文本缓冲）
- `.../messages/MessageBacklog.kt`（字节环形、供重渲染）
- `.../messages/MessageProcessor.kt`（channel 10、100ms 批量、过滤前置）
- `.../service/LogcatServiceImpl.kt`（`-v long/-v epoch`、`-t/-T/-d`、`logcat -c`）
- `.../devices/Device.kt:181-184`（默认流式参数）
- `.../LogcatMainPanel.kt`（上下文守卫、pause/restart、隐形模式、切换/清空）
- `.../util/LogcatEvent.kt` + `util/MessagesFile.kt`（不可见落盘回灌）
- 源码入口：`https://android.googlesource.com/platform/tools/adt/idea/+/refs/heads/mirror-goog-studio-main/logcat/`

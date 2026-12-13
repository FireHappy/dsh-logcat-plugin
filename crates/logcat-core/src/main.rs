//! dsh-logcat-plugin 的 Rust 日志核（sidecar 契约 v1）。
//!
//! 三个子命令，stdout 全是 NDJSON（一行一个 JSON 对象），stderr 是人类可读诊断：
//!
//! ```text
//! logcat-core devices
//!   → {"type":"devices","adb":{"path":…,"version":…},"list":[{"serial","state","model","product"}]}
//! logcat-core stream --serial <S> [--level <L>] [--pid <P>]
//!   → 每条日志一行：{"time":"MM-DD HH:MM:SS.mmm","pid":…,"tid":…,"level":"I","tag":…,"msg":…}
//!     兜底行：{"raw":"…"}（没有 threadtime 前缀且无上一条可并入）
//!     错误帧：{"type":"error","code":…,"message":…}
//! logcat-core clear --serial <S>
//!   → 无输出（执行 adb logcat -b all -c）
//! ```
//!
//! 退出码（契约 §1）：`0` 正常 / `2` adb 不可用或参数非法 / `3` 设备异常。
//!
//! 设计约束：
//! - 只依赖标准库（零第三方 crate），构建快、分发单二进制；
//! - `adb` 只从 PATH 找，不内置、不下载（契约 §3.4 `adb_missing`）；
//! - 不用 shell 拼命令（路径含空格也安全）；
//! - 续行（无 threadtime 前缀的堆栈行）并入上一条 `msg`，保证「一行 = 一条日志」。

use std::io::{self, BufRead, BufReader, Write};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::collections::HashMap;
use std::time::Duration;
use std::process::{Command, ExitCode, Stdio};
use std::thread;

/// 当前契约版本里唯一的 streamId（宿主 M1 单流）。
const STREAM_ID: &str = "s1";

/// 当前 adb 子进程 pid：核被信号终止时先杀掉它，避免留下孤儿 `adb logcat`
/// （孤儿会持续占用设备端的日志读取器，累积后新连接收不到数据——这是面板
/// 「一直断」的根因）。
static ADB_PID: AtomicI32 = AtomicI32::new(0);

const SIGKILL: i32 = 9;
const SIGHUP: i32 = 1;
const SIGINT: i32 = 2;
const SIGTERM: i32 = 15;

extern "C" {
    fn signal(signum: i32, handler: extern "C" fn(i32)) -> usize;
    fn kill(pid: i32, sig: i32) -> i32;
    fn write(fd: i32, buf: *const u8, count: usize) -> isize;
    fn _exit(status: i32) -> !;
}

/// 信号处理：只做 async-signal-safe 的 kill + _exit，绝不回到主循环。
extern "C" fn handle_termination(_signal: i32) {
    unsafe {
        write(2, b"logcat-core: termination signal, killing adb\n".as_ptr(), 48);
    }
    let pid = ADB_PID.load(Ordering::SeqCst);
    let line = format!("logcat-core: adb pid={}\n", pid);
    unsafe {
        write(2, line.as_ptr(), line.len());
    }
    if pid > 0 {
        let killed = unsafe { kill(pid, SIGKILL) };
        let line2 = format!("logcat-core: kill({}, 9)={}\n", pid, killed);
        unsafe {
            write(2, line2.as_ptr(), line2.len());
        }
    }
    unsafe {
        // 非 0：宿主据此判断是"意外终止"并重启核；0 会被当成正常结束而卡死。
        _exit(143);
    }
}

/// 安装终止信号处理（只在 stream 子命令里调用）。
/// 毫秒时间戳（只用于静默检测，不需要精度）。
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 最后收到日志行的时间（毫秒）；0 = 还没收到过。
static LAST_LINE_MS: AtomicU64 = AtomicU64::new(0);

/// 跑一次 adb 并带超时：adb server 卡住时 `.output()` 会永久阻塞，
/// 监视线程不能被它挂死（真实长停里 `adb shell pkill` 就因此卡住过）。
fn run_adb_timeout(args: &[&str], timeout_ms: u64) -> Option<(bool, String)> {
    let mut child = Command::new("adb")
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = now_ms() + timeout_ms;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let mut output = String::new();
                if let Some(mut stdout) = child.stdout.take() {
                    let _ = io::Read::read_to_string(&mut stdout, &mut output);
                }
                return Some((status.success(), output));
            }
            Ok(None) => {}
            Err(_) => return None,
        }
        if now_ms() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// 查某个 serial 当前的 `transport_id`（adb devices -l 里的 `transport_id:N`）。
/// Wi-Fi adb 每次重连都会换一个新的 transport；旧 log 流绑在旧 transport 上，
/// 换了之后不会收到 EOF，只会永远等下去。
fn transport_id_of(serial: &str) -> Option<String> {
    let (ok, text) = run_adb_timeout(&["devices", "-l"], 3000)?;
    if !ok {
        return None;
    }
    let text = text.as_str();
    for raw in text.lines() {
        let mut fields = raw.split_whitespace();
        if fields.next() != Some(serial) {
            continue;
        }
        for field in fields {
            if let Some(value) = field.strip_prefix("transport_id:") {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// transport 变化监视：Wi-Fi adb 重连后旧 `adb logcat` 会僵死在旧 transport 上，
/// 这里检测到 transport_id 变了就杀掉当前 adb，让主循环 EOF 退出、宿主按 `--since` 重建流。
fn spawn_transport_monitor(serial: String, initial: Option<String>) {
    thread::spawn(move || {
        let mut last = initial;
        loop {
            thread::sleep(Duration::from_millis(8000));
            let current = transport_id_of(&serial);
            if current.is_none() {
                // 设备从 adb devices 里消失：交给静默检测/宿主错误处理，不在这里动手。
                continue;
            }
            if last.is_none() {
                last = current;
                continue;
            }
            if current != last {
                eprintln!(
                    "logcat-core: adb transport changed ({} -> {:?}), restarting adb logcat",
                    last.as_deref().unwrap_or("-"),
                    current
                );
                let pid = ADB_PID.load(Ordering::SeqCst);
                if pid > 0 {
                    let _ = Command::new("kill").args(["-KILL", &pid.to_string()]).status();
                }
                return;
            }
        }
    });
}

/// adb logcat 在 adb 传输重建（Wi-Fi 抖动/重连）后可能永久挂死：设备仍 online、
/// 新客户端能读，但这条长连既不产出数据也不退出，宿主看到的只是「日志停了」。
///
/// 这是**兜底**，不是主路径：正常情况由 transport 变化（adb 重连）立刻触发重启；
/// 只有在 transport 看起来没变但流已死（网络黑洞、adb server 卡住）时才靠它，
/// 所以阈值放长（120s），避免设备真的安静时被反复重启。
///
/// 静默超过阈值就做两件事：
///   1. 清掉设备侧残留的 `logcat -v threadtime`（adb 客户端被杀后它可能变孤儿，
///      继续占着 reader，让后续新连接也读不到数据）；
///   2. 杀掉本进程的 adb，让读循环 EOF 退出，宿主按契约用 `--since` 重启流。
fn spawn_stall_monitor(serial: String, stall_ms: u64) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(5000));
        let last = LAST_LINE_MS.load(Ordering::SeqCst);
        if last == 0 {
            continue;
        }
        if now_ms().saturating_sub(last) < stall_ms {
            continue;
        }
        eprintln!(
            "logcat-core: no log output for {}ms, restarting adb logcat (cleanup + kill)",
            stall_ms
        );
        // 先杀自己这边的 adb（SIGKILL，保证读循环拿到 EOF），再做设备侧清理。
        let pid = ADB_PID.load(Ordering::SeqCst);
        if pid > 0 {
            let _ = Command::new("kill").args(["-KILL", &pid.to_string()]).status();
        }
        // 清理设备侧孤儿 reader；adb 自己卡住时这条也可能卡，所以带 3s 超时。
        let _ = run_adb_timeout(
            &["-s", &serial, "shell", "pkill", "-f", "logcat -v threadtime"],
            3000,
        );
        // 避免在 adb 退出前的几秒里重复触发。
        LAST_LINE_MS.store(now_ms(), Ordering::SeqCst);
        thread::sleep(Duration::from_millis(1000));
    });
}

fn install_signal_handlers() {
    unsafe {
        let previous = signal(SIGTERM, handle_termination);
        eprintln!("logcat-core: signal handlers installed (prev={:#x})", previous);
    }
}

/// pid → 进程名（应用包名/进程名）映射，后台每 10 秒刷新一次。
type ProcessMap = Arc<Mutex<HashMap<u32, String>>>;

fn refresh_process_map(serial: &str, map: &ProcessMap) {
    // 新设备支持 `ps -A -o PID,NAME`；旧设备回退到默认 `ps` 输出。
    let mut next: HashMap<u32, String> = HashMap::new();
    if let Ok(output) = Command::new("adb")
        .args(["-s", serial, "shell", "ps", "-A", "-o", "PID,NAME"])
        .output()
    {
        if output.status.success() {
            for line in String::from_utf8_lossy(&output.stdout).lines().skip(1) {
                let mut fields = line.split_whitespace();
                if let (Some(pid), Some(name)) = (fields.next(), fields.next()) {
                    if let Ok(pid) = pid.parse::<u32>() {
                        next.insert(pid, name.to_string());
                    }
                }
            }
        }
    }
    if next.is_empty() {
        if let Ok(output) = Command::new("adb").args(["-s", serial, "shell", "ps"]).output() {
            if output.status.success() {
                for line in String::from_utf8_lossy(&output.stdout).lines().skip(1) {
                    let fields: Vec<&str> = line.split_whitespace().collect();
                    if fields.len() >= 2 {
                        if let (Ok(pid), Some(name)) = (fields[1].parse::<u32>(), fields.last()) {
                            next.insert(pid, name.to_string());
                        }
                    }
                }
            }
        }
    }
    if !next.is_empty() {
        if let Ok(mut guard) = map.lock() {
            *guard = next;
        }
    }
}

/// 后台线程：定期刷新进程表（每 10 秒），供日志行补 `app` 字段。
fn spawn_process_map_refresher(serial: &str) -> ProcessMap {
    let map: ProcessMap = Arc::new(Mutex::new(HashMap::new()));
    let thread_map = Arc::clone(&map);
    let thread_serial = serial.to_string();
    thread::spawn(move || loop {
        refresh_process_map(&thread_serial, &thread_map);
        thread::sleep(Duration::from_secs(10));
    });
    map
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("devices") => devices_main(),
        Some("stream") => stream_main(&args[1..]),
        Some("clear") => clear_main(&args[1..]),
        _ => {
            eprintln!("usage: logcat-core devices | stream --serial <S> [--level <L>] [--pid <P>] | clear --serial <S>");
            ExitCode::from(2)
        }
    }
}

// ---------------------------------------------------------------------------
// 小工具：JSON 转义 / 错误帧 / adb 调用
// ---------------------------------------------------------------------------

/// JSON 字符串转义（核输出只拼字符串，不引第三方序列化库）。
fn json_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 8);
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// 输出协议错误帧（契约 §3.4）。
fn emit_error(code: &str, message: &str) {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(
        out,
        "{{\"type\":\"error\",\"code\":\"{}\",\"message\":\"{}\",\"streamId\":\"{}\"}}",
        json_escape(code),
        json_escape(message),
        STREAM_ID
    );
}

/// 跑一次 adb 并收输出。`Err` 表示 adb 起不来（NotFound 等）。
fn run_adb(args: &[&str]) -> io::Result<std::process::Output> {
    Command::new("adb").args(args).output()
}

/// 把 io 错误归类成契约错误码。
fn adb_error_code(error: &io::Error) -> &'static str {
    if error.kind() == io::ErrorKind::NotFound {
        "adb_missing"
    } else {
        "adb_start_failed"
    }
}

// ---------------------------------------------------------------------------
// devices
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct DeviceInfo {
    serial: String,
    state: String,
    model: String,
    product: Option<String>,
}

/// 解析 `adb devices -l` 输出：首列 serial、次列 state、`model:` 属性补型号。
fn parse_devices(text: &str) -> Vec<DeviceInfo> {
    let mut devices = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("List of devices") || line.starts_with("* ") {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(serial) = parts.next() else { continue };
        let Some(state) = parts.next() else { continue };
        let mut model = String::new();
        let mut product = None;
        for attr in parts {
            if let Some(value) = attr.strip_prefix("model:") {
                model = value.to_string();
            } else if let Some(value) = attr.strip_prefix("product:") {
                product = Some(value.to_string());
            }
        }
        devices.push(DeviceInfo {
            serial: serial.to_string(),
            state: state.to_string(),
            model,
            product,
        });
    }
    devices
}

/// `adb version` 里的 path / version（失败返回空字段）。
fn adb_version_info() -> (String, String) {
    let Ok(output) = run_adb(&["version"]) else {
        return (String::new(), String::new());
    };
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    let mut path = String::new();
    let mut version = String::new();
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Installed as ") {
            path = rest.to_string();
        } else if let Some(rest) = line.strip_prefix("Android Debug Bridge version ") {
            version = rest.to_string();
        }
    }
    (path, version)
}

fn devices_main() -> ExitCode {
    let output = match run_adb(&["devices", "-l"]) {
        Ok(output) => output,
        Err(error) => {
            emit_error(adb_error_code(&error), &error.to_string());
            return ExitCode::from(2);
        }
    };
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        emit_error("adb_start_failed", &format!("adb devices exited with {:?}: {}", output.status.code(), detail));
        return ExitCode::from(2);
    }

    let mut devices = parse_devices(&String::from_utf8_lossy(&output.stdout));
    // model 缺失时按契约补 `getprop ro.product.model`；失败置空，不阻塞列表。
    for device in devices.iter_mut() {
        if device.state == "device" && device.model.is_empty() {
            if let Ok(output) = run_adb(&["-s", &device.serial, "shell", "getprop", "ro.product.model"]) {
                let model = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !model.is_empty() {
                    device.model = model;
                }
            }
        }
    }

    let (adb_path, adb_version) = adb_version_info();
    let list = devices
        .iter()
        .map(|device| {
            let product = match &device.product {
                Some(product) => format!(",\"product\":\"{}\"", json_escape(product)),
                None => String::new(),
            };
            format!(
                "{{\"serial\":\"{}\",\"state\":\"{}\",\"model\":\"{}\"{}}}",
                json_escape(&device.serial),
                json_escape(&device.state),
                json_escape(&device.model),
                product
            )
        })
        .collect::<Vec<_>>()
        .join(",");

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(
        out,
        "{{\"type\":\"devices\",\"adb\":{{\"path\":\"{}\",\"version\":\"{}\"}},\"list\":[{}]}}",
        json_escape(&adb_path),
        json_escape(&adb_version),
        list
    );
    ExitCode::SUCCESS
}

// ---------------------------------------------------------------------------
// stream
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct LogLine {
    time: String,
    pid: u32,
    tid: u32,
    level: char,
    tag: String,
    msg: String,
}

/// threadtime 行解析：`MM-DD HH:MM:SS.mmm  PID  TID L TAG: msg`。
/// 返回 `None` 表示没有 threadtime 前缀（续行 / 兜底行）。
fn parse_threadtime(line: &str) -> Option<LogLine> {
    let bytes = line.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let fixed_time = (0..18).all(|i| match i {
        2 => bytes[i] == b'-',
        5 => bytes[i] == b' ',
        8 | 11 => bytes[i] == b':',
        14 => bytes[i] == b'.',
        _ => bytes[i].is_ascii_digit(),
    });
    if !fixed_time || bytes[18] != b' ' {
        return None;
    }
    let time = line[..18].to_string();

    // 依次取 pid / tid / level，剩余部分为 `tag: msg`（字段间可能多空格对齐）。
    let (pid, rest) = take_field(&line[19..])?;
    let (tid, rest) = take_field(rest)?;
    let (level_field, rest) = take_field(rest)?;
    let level = level_field.chars().next()?;
    let (tag, msg) = match rest.split_once(": ") {
        Some((tag, msg)) => (tag.trim().to_string(), msg.to_string()),
        None => (String::new(), rest.trim_start().to_string()),
    };

    Some(LogLine {
        time,
        pid: pid.parse().ok()?,
        tid: tid.parse().ok()?,
        level,
        tag,
        msg,
    })
}

/// 取一段以空白开头的字段：返回 (token, 剩余部分)。
fn take_field(source: &str) -> Option<(&str, &str)> {
    let source = source.trim_start_matches(' ');
    if source.is_empty() {
        return None;
    }
    let end = source.find(' ').unwrap_or(source.len());
    Some((&source[..end], &source[end..]))
}

/// 级别过滤权重（V1 只做 V|D|I|W|E|F；未知按 I 处理但不过滤）。
fn level_rank(level: char) -> Option<u8> {
    match level.to_ascii_uppercase() {
        'V' => Some(0),
        'D' => Some(1),
        'I' => Some(2),
        'W' => Some(3),
        'E' => Some(4),
        'F' => Some(5),
        _ => None,
    }
}

fn write_log_line<W: Write>(out: &mut W, line: &LogLine, app: &str) -> io::Result<()> {
    if app.is_empty() {
        writeln!(
            out,
            "{{\"time\":\"{}\",\"pid\":{},\"tid\":{},\"level\":\"{}\",\"tag\":\"{}\",\"msg\":\"{}\"}}",
            json_escape(&line.time),
            line.pid,
            line.tid,
            line.level,
            json_escape(&line.tag),
            json_escape(&line.msg)
        )
    } else {
        writeln!(
            out,
            "{{\"time\":\"{}\",\"pid\":{},\"tid\":{},\"level\":\"{}\",\"tag\":\"{}\",\"app\":\"{}\",\"msg\":\"{}\"}}",
            json_escape(&line.time),
            line.pid,
            line.tid,
            line.level,
            json_escape(&line.tag),
            json_escape(app),
            json_escape(&line.msg)
        )
    }
}

fn write_raw_line<W: Write>(out: &mut W, raw: &str) -> io::Result<()> {
    writeln!(out, "{{\"raw\":\"{}\"}}", json_escape(raw))
}

/// 设备状态查询结果。
enum DeviceLookup {
    AdbMissing,
    Missing,
    Offline,
    Unauthorized,
    Online,
}

fn lookup_device(serial: &str) -> DeviceLookup {
    let output = match run_adb(&["devices", "-l"]) {
        Ok(output) => output,
        Err(_) => return DeviceLookup::AdbMissing,
    };
    let devices = parse_devices(&String::from_utf8_lossy(&output.stdout));
    match devices.iter().find(|device| device.serial == serial) {
        None => DeviceLookup::Missing,
        Some(device) => match device.state.as_str() {
            "device" => DeviceLookup::Online,
            "offline" => DeviceLookup::Offline,
            "unauthorized" => DeviceLookup::Unauthorized,
            _ => DeviceLookup::Offline,
        },
    }
}

fn stream_main(args: &[String]) -> ExitCode {
    let mut serial = String::new();
    let mut min_level = 0u8;
    let mut pid_filter: Option<u32> = None;
    let mut since: Option<String> = None;

    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--serial" => {
                if let Some(value) = args.get(index + 1) {
                    serial = value.clone();
                }
                index += 1;
            }
            "--level" => {
                if let Some(value) = args.get(index + 1).and_then(|value| value.chars().next()) {
                    min_level = level_rank(value).unwrap_or(0);
                }
                index += 1;
            }
            "--pid" => {
                pid_filter = args.get(index + 1).and_then(|value| value.parse().ok());
                index += 1;
            }
            "--since" => {
                // 断点续读：只输出该 threadtime 之后的日志，避免核重启时把设备历史重复灌一遍。
                since = args.get(index + 1).cloned();
                index += 1;
            }
            other => eprintln!("logcat-core: ignoring unknown argument {:?}", other),
        }
        index += 1;
    }

    if serial.is_empty() {
        emit_error("bad_request", "--serial is required");
        return ExitCode::from(2);
    }

    match lookup_device(&serial) {
        DeviceLookup::AdbMissing => {
            emit_error("adb_missing", "adb not found in PATH");
            return ExitCode::from(2);
        }
        DeviceLookup::Missing => {
            emit_error("device_not_found", &format!("device {} not found in adb devices", serial));
            return ExitCode::from(3);
        }
        DeviceLookup::Offline => {
            emit_error("device_offline", &format!("device {} is offline", serial));
            return ExitCode::from(3);
        }
        DeviceLookup::Unauthorized => {
            emit_error("device_unauthorized", &format!("device {} is unauthorized", serial));
            return ExitCode::from(3);
        }
        DeviceLookup::Online => {}
    }

    install_signal_handlers();
    let process_map = spawn_process_map_refresher(&serial);
    let initial_transport = transport_id_of(&serial);
    let mut adb = Command::new("adb");
    adb.args(["-s", &serial, "logcat", "-v", "threadtime"]);
    if let Some(since) = since.as_deref() {
        if !since.trim().is_empty() {
            adb.arg("-T").arg(since); // -T 支持 `MM-DD HH:MM:SS.mmm` 时间戳
        }
    }
    let child = adb.stdout(Stdio::piped()).stderr(Stdio::piped()).spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) => {
            emit_error(adb_error_code(&error), &error.to_string());
            return ExitCode::from(2);
        }
    };
    ADB_PID.store(child.id() as i32, Ordering::SeqCst);
    LAST_LINE_MS.store(now_ms(), Ordering::SeqCst);
    spawn_stall_monitor(serial.clone(), 120_000);
    spawn_transport_monitor(serial.clone(), initial_transport);
    eprintln!("logcat-core: stored adb pid={} (child.id={})", ADB_PID.load(Ordering::SeqCst), child.id());

    // stderr 只是诊断：原样转发到核的 stderr，宿主记日志不解析。
    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("{}", line);
            }
        });
    }

    let stdout_source = child.stdout.take();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    let mut pending: Option<LogLine> = None;

    if let Some(source) = stdout_source {
        // 按字节读行，再 lossy 转字符串。
        // 不能用 `BufReader::lines()`：任何一行含非法 UTF-8 都会返回 Err，
        // 而设备日志里确实存在这种行（实测 logcat 缓冲里有一行含非 UTF-8 字节），
        // 旧代码把它当 EOF 直接 break —— 表现为核「吐完缓冲就退出」，宿主不断用
        // 同一个 --since 重启，面板于是冻结在固定时间点并把缓冲边界横幅重放出来。
        let mut reader = BufReader::new(source);
        let mut buffer: Vec<u8> = Vec::with_capacity(1024);
        let mut replaced_lines: u64 = 0;
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) => break,
                Ok(_) => {}
                Err(error) => {
                    eprintln!("logcat-core: read error on adb stdout: {}", error);
                    break;
                }
            }
            let decoded = String::from_utf8_lossy(&buffer);
            if decoded.contains('\u{FFFD}') {
                replaced_lines += 1;
                if replaced_lines <= 3 {
                    eprintln!("logcat-core: line #{} had invalid UTF-8 bytes (replaced)", replaced_lines);
                }
            }
            let line = decoded.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                continue;
            }
            // adb logcat 每读到一个缓冲区会打印 `--------- beginning of main/system`。
            // 它不是日志：既不该封成错误行，也不该被当成堆栈续行拼进上一条 msg。
            // 丢弃时也不能刷新 LAST_LINE_MS，否则静默检测会被它喂活。
            if line.starts_with("--------- beginning of ") {
                continue;
            }
            LAST_LINE_MS.store(now_ms(), Ordering::SeqCst);
            if let Some(parsed) = parse_threadtime(line) {
                // 上一条日志已经完整，先按过滤规则输出。
                if let Some(previous) = pending.take() {
                    if should_emit(&previous, min_level, pid_filter) {
                        let app = process_map.lock().ok().and_then(|map| map.get(&previous.pid).cloned()).unwrap_or_default();
                        let _ = write_log_line(&mut out, &previous, &app);
                    }
                }
                pending = Some(parsed);
            } else if let Some(current) = pending.as_mut() {
                // 续行（堆栈等）并入上一条 msg。
                current.msg.push('\n');
                current.msg.push_str(line);
            } else {
                let _ = write_raw_line(&mut out, line);
            }
        }
    }
    if let Some(previous) = pending {
        if should_emit(&previous, min_level, pid_filter) {
            let app = process_map.lock().ok().and_then(|map| map.get(&previous.pid).cloned()).unwrap_or_default();
            let _ = write_log_line(&mut out, &previous, &app);
        }
    }
    let _ = out.flush();
    // stdout 已 EOF，但 adb 客户端未必退出：某些传输异常会使读取端结束、
    // 子进程仍卡在内部等待。不能直接 wait()，否则核永远保持存活，宿主也不会重连。
    let already_exited = child.try_wait().ok().flatten();
    if already_exited.is_none() {
        eprintln!("logcat-core: adb stdout reached EOF but process still alive; terminating adb");
        let _ = child.kill();
    }
    let status = already_exited.map(Ok).unwrap_or_else(|| child.wait());
    ADB_PID.store(0, Ordering::SeqCst);

    match status {
        Ok(status) if status.success() => ExitCode::SUCCESS,
        Ok(status) => {
            emit_error("unexpected_eof", &format!("adb logcat exited with {:?}", status.code()));
            ExitCode::from(3)
        }
        Err(error) => {
            emit_error("unexpected_eof", &error.to_string());
            ExitCode::from(3)
        }
    }
}

/// 级别与 pid 过滤（服务端预过滤，契约 §2）。
fn should_emit(line: &LogLine, min_level: u8, pid_filter: Option<u32>) -> bool {
    if let Some(pid) = pid_filter {
        if line.pid != pid {
            return false;
        }
    }
    if let Some(rank) = level_rank(line.level) {
        if rank < min_level {
            return false;
        }
    }
    true
}

// ---------------------------------------------------------------------------
// clear
// ---------------------------------------------------------------------------

fn clear_main(args: &[String]) -> ExitCode {
    let mut serial = String::new();
    let mut index = 0;
    while index < args.len() {
        if args[index] == "--serial" {
            if let Some(value) = args.get(index + 1) {
                serial = value.clone();
            }
            index += 1;
        }
        index += 1;
    }
    if serial.is_empty() {
        eprintln!("logcat-core clear: --serial is required");
        return ExitCode::from(2);
    }
    match Command::new("adb")
        .args(["-s", &serial, "logcat", "-b", "all", "-c"])
        .status()
    {
        Ok(status) if status.success() => ExitCode::SUCCESS,
        Ok(status) => {
            eprintln!("logcat-core clear: adb exited with {:?}", status.code());
            ExitCode::from(3)
        }
        Err(error) => {
            eprintln!("logcat-core clear: {}", error);
            ExitCode::from(2)
        }
    }
}

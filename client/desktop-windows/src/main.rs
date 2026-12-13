#[cfg(windows)]
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Write};
#[cfg(windows)]
use std::io::{BufRead, Read};
#[cfg(windows)]
use std::path::Path;
#[cfg(windows)]
use std::sync::{Arc, mpsc::{self, Receiver}};
#[cfg(windows)]
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use std::thread;

#[cfg(windows)]
mod snapshot;
#[cfg(windows)]
mod windows;

type Result<T> = std::result::Result<T, String>;

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Bounds {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[cfg(windows)]
impl Bounds {
    fn within_tolerance(self, other: Self, tolerance: u32) -> bool {
        self.x.abs_diff(other.x) <= tolerance
            && self.y.abs_diff(other.y) <= tolerance
            && self.width.abs_diff(other.width) <= tolerance
            && self.height.abs_diff(other.height) <= tolerance
    }

    fn valid(&self) -> bool {
        self.width > 0
            && self.height > 0
            && self.width <= 65_536
            && self.height <= 65_536
            && self.x.unsigned_abs() <= 1_000_000
            && self.y.unsigned_abs() <= 1_000_000
    }
}

#[cfg(windows)]
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct WindowSpec {
    handle: String,
    bounds: Bounds,
    role: WindowRole,
}

#[cfg(windows)]
#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
struct TrayLayout {
    bounds: Bounds,
    clip: Bounds,
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DockPreviewLayout {
    request_id: u64,
    anchor: Bounds,
    window_ids: Vec<String>,
    expires_at: u64,
}

#[cfg(windows)]
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum WindowRole {
    Background,
    Overlay,
}

#[cfg(windows)]
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Palette { Day, Night }


#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: u32,
    deadline_ms: u64,
    body: Command,
}

#[cfg(windows)]
impl Request {
    fn remaining(&self) -> Result<Duration> {
        if self.id == 0 {
            return Err("invalid desktop request ID".into());
        }
        until(self.deadline_ms)
    }
}

#[cfg(windows)]
fn until(deadline_ms: u64) -> Result<Duration> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|error| error.to_string())?;
    Duration::from_millis(deadline_ms)
        .checked_sub(now)
        .filter(|remaining| !remaining.is_zero() && *remaining <= Duration::from_secs(30))
        .ok_or_else(|| "桌面请求已过期或期限无效。".into())
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Prepare { parent_pid: u32, takeover: bool, palette: Palette, windows: Vec<WindowSpec>, work_area: Bounds },
    Commit { palette: Palette },
    Heartbeat {},
    SetPalette { palette: Palette },
    SetTrayLayout { layout: Option<TrayLayout> },
    SetDockPreview { layout: Option<DockPreviewLayout> },
    Focus { handle: String },
    RefreshApplications {},
    ActivateExternal { window_id: String, allow_remote: bool, preview_request_id: Option<u64> },
    CancelExternalInteraction {},
    AuthorizeExternalFocus { activation_id: String, granted: bool },
    LaunchExternal { target: String, app_id: String, source_window_ids: Option<Vec<String>> },
    CloseExternal { window_ids: Vec<String> },
    GetJumpListTasks { target: String },
    ActivateJumpListTask { target: String, task_id: String, source_name: String },
    Stop {},
}

fn write_frame(bytes: &[u8]) -> io::Result<()> {
    let mut output = io::stdout().lock();
    output.write_all(bytes)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn emit_frame(bytes: &[u8]) {
    if let Err(error) = write_frame(bytes) {
        let _ = writeln!(io::stderr(), "desktop stdout: {error}");
        // 独立 guardian 持有恢复记录和热键。失去控制端后结束本次宿主。
        std::process::exit(1);
    }
}

fn emit(value: serde_json::Value) {
    emit_frame(value.to_string().as_bytes());
}

#[cfg(windows)]
fn commands(ready: Arc<windows::Event>) -> Receiver<Result<Request>> {
    let (sender, receiver) = mpsc::sync_channel(16);
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut input = stdin.lock();
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            let request = match input.by_ref().take(65_537).read_until(b'\n', &mut bytes) {
                Ok(0) => break,
                Ok(_) if bytes.len() <= 65_536 && bytes.last() == Some(&b'\n') => {
                    serde_json::from_slice(&bytes).map_err(|error| format!("invalid command: {error}"))
                }
                Ok(_) => Err("command exceeds 64 KiB or is incomplete".into()),
                Err(error) => Err(format!("stdin: {error}")),
            };
            let failed = request.is_err();
            if sender.send(request).is_err() {
                return;
            }
            if let Err(error) = ready.set() {
                let _ = writeln!(io::stderr(), "signal desktop command: {error}");
                return;
            }
            if failed {
                break;
            }
        }
        drop(sender);
        if let Err(error) = ready.set() {
            let _ = writeln!(io::stderr(), "signal desktop command EOF: {error}");
        }
    });
    receiver
}

#[cfg(windows)]
fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    fn journal(path: &str) -> Result<&Path> {
        let path = Path::new(path);
        if path.is_absolute() { Ok(path) } else { Err("journal path must be absolute".into()) }
    }
    match args.as_slice() {
        ["check-runtime"] => emit(json!({ "event": "runtime_ready", "arch": std::env::consts::ARCH })),
        ["display-bounds", request] => {
            if request.len() > 16_384 {
                return Err("display bounds request is too large".into());
            }
            let requested: Vec<Bounds> = serde_json::from_str(request)
                .map_err(|error| format!("invalid display bounds: {error}"))?;
            if requested.len() > 32 || requested.iter().any(|bounds| !bounds.valid()) {
                return Err("invalid display bounds count or geometry".into());
            }
            emit(json!({ "event": "display_bounds", "displays": windows::display_bounds(&requested)? }));
        }
        ["tray-probe", handle] => {
            let handle: usize = handle.parse().map_err(|_| "invalid taskbar handle")?;
            if handle == 0 {
                return Err("invalid taskbar handle".into());
            }
            return windows::tray_probe(handle as u64);
        }
        ["refresh-static-wallpaper"] => return windows::refresh_static_wallpaper(),
        ["tray-style-attach", pid, channel] => {
            return windows::tray_style_attach(pid.parse().map_err(|_| "invalid Explorer process")?, channel);
        }
        ["allow-foreground", parent, host] => {
            return windows::allow_foreground(
                parent.parse().map_err(|_| "invalid parent process ID")?,
                host.parse().map_err(|_| "invalid host process ID")?,
            );
        }
        ["host", "--journal", path] => return windows::host(journal(path)?),
        ["recover", "--journal", path] => return windows::recover(journal(path)?),
        ["guardian", "--journal", path, "--session", session] => return windows::guardian(journal(path)?, session),
        _ => return Err("invalid desktop helper arguments".into()),
    }
    Ok(())
}

#[cfg(not(windows))]
fn run() -> Result<()> {
    Err("Explorer desktop hosting is available on Windows only".into())
}

fn main() {
    if let Err(reason) = run() {
        emit(json!({ "event": "failure", "reason": reason }));
        std::process::exit(1);
    }
}

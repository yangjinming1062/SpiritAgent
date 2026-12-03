#[cfg(windows)]
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Write};
#[cfg(windows)]
use std::io::{BufRead, Read};
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::mpsc::{self, Receiver};
#[cfg(windows)]
use std::thread;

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
impl WindowRole {
    fn is_top_level(self) -> bool {
        self == Self::Overlay
    }
}

#[cfg(windows)]
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Palette { Day, Night }

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Prepare {
        id: u32,
        parent_pid: u32,
        takeover: bool,
        palette: Palette,
        windows: Vec<WindowSpec>,
        work_area: Bounds,
    },
    Commit { id: u32, palette: Palette },
    Heartbeat {
        id: u32,
    },
    SetPalette {
        id: u32,
        palette: Palette,
    },
    SetTrayLayout {
        id: u32,
        layout: Option<TrayLayout>,
    },
    SetDockPreview {
        id: u32,
        layout: Option<DockPreviewLayout>,
    },
    Focus {
        id: u32,
        handle: String,
    },
    RefreshApplications {
        id: u32,
    },
    ActivateExternal {
        id: u32,
        window_id: String,
        allow_remote: bool,
        preview_request_id: Option<u64>,
    },
    CancelExternalInteraction {
        id: u32,
    },
    AuthorizeExternalFocus {
        id: u32,
        activation_id: String,
        granted: bool,
    },
    LaunchExternal {
        id: u32,
        target: String,
        app_id: String,
        source_window_ids: Option<Vec<String>>,
    },
    CloseExternal {
        id: u32,
        window_ids: Vec<String>,
    },
    GetJumpListTasks {
        id: u32,
        target: String,
    },
    ActivateJumpListTask {
        id: u32,
        target: String,
        task_id: String,
        source_name: String,
        expires_at: u64,
    },
    Stop {
        id: u32,
    },
}

#[cfg(windows)]
impl Command {
    fn id(&self) -> u32 {
        match self {
            Self::Prepare { id, .. }
            | Self::Commit { id, .. }
            | Self::Heartbeat { id }
            | Self::SetPalette { id, .. }
            | Self::SetTrayLayout { id, .. }
            | Self::SetDockPreview { id, .. }
            | Self::Focus { id, .. }
            | Self::RefreshApplications { id }
            | Self::ActivateExternal { id, .. }
            | Self::CancelExternalInteraction { id }
            | Self::AuthorizeExternalFocus { id, .. }
            | Self::LaunchExternal { id, .. }
            | Self::CloseExternal { id, .. }
            | Self::GetJumpListTasks { id, .. }
            | Self::ActivateJumpListTask { id, .. }
            | Self::Stop { id } => *id,
        }
    }
}

fn emit(value: serde_json::Value) {
    let stdout = io::stdout();
    let mut output = stdout.lock();
    let _ = writeln!(output, "{value}");
    let _ = output.flush();
}

#[cfg(windows)]
fn commands() -> Receiver<Result<Command>> {
    let (sender, receiver) = mpsc::sync_channel(16);
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut input = stdin.lock();
        loop {
            let mut bytes = Vec::new();
            let count = match input.by_ref().take(65_537).read_until(b'\n', &mut bytes) {
                Ok(count) => count,
                Err(error) => {
                    let _ = sender.send(Err(format!("stdin: {error}")));
                    break;
                }
            };
            if count == 0 {
                break;
            }
            if bytes.len() > 65_536 || bytes.last() != Some(&b'\n') {
                let _ = sender.send(Err("command exceeds 64 KiB or is incomplete".into()));
                break;
            }
            let parsed =
                serde_json::from_slice(&bytes).map_err(|error| format!("invalid command: {error}"));
            if sender.send(parsed).is_err() {
                break;
            }
        }
    });
    receiver
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mode = args
        .first()
        .ok_or("missing check-runtime, display-bounds, tray-probe, allow-foreground, host, guardian, or recover mode")?;
    if mode == "check-runtime" && args.len() == 1 {
        #[cfg(windows)]
        {
            emit(json!({
                "event": "runtime_ready",
                "arch": std::env::consts::ARCH,
                "version": env!("CARGO_PKG_VERSION"),
            }));
            return Ok(());
        }
        #[cfg(not(windows))]
        return Err("Explorer desktop hosting is available on Windows only".into());
    }
    if mode == "display-bounds" && args.len() == 2 {
        #[cfg(windows)]
        {
            if args[1].len() > 16_384 {
                return Err("display bounds request is too large".into());
            }
            let requested: Vec<Bounds> = serde_json::from_str(&args[1])
                .map_err(|error| format!("invalid display bounds: {error}"))?;
            if requested.len() > 32 || requested.iter().any(|bounds| !bounds.valid()) {
                return Err("invalid display bounds count or geometry".into());
            }
            let displays = windows::display_bounds(&requested)?;
            emit(json!({ "event": "display_bounds", "displays": displays }));
            return Ok(());
        }
        #[cfg(not(windows))]
        return Err("Native display geometry is available on Windows only".into());
    }
    if mode == "tray-probe" && args.len() == 2 {
        #[cfg(windows)]
        {
            let handle = args[1].parse::<u64>().map_err(|_| "invalid taskbar handle")?;
            if handle == 0 || handle > usize::MAX as u64 {
                return Err("invalid taskbar handle".into());
            }
            return windows::tray_probe(handle);
        }
        #[cfg(not(windows))]
        return Err("Native system tray query is available on Windows only".into());
    }
    #[cfg(windows)]
    if mode == "refresh-static-wallpaper" && args.len() == 1 {
        return windows::refresh_static_wallpaper();
    }
    if mode == "tray-style-attach" && args.len() == 3 {
        #[cfg(windows)]
        {
            let pid = args[1].parse::<u32>().map_err(|_| "invalid Explorer process")?;
            return windows::tray_style_attach(pid, &args[2]);
        }
        #[cfg(not(windows))]
        return Err("Native tray styling is available on Windows only".into());
    }
    if mode == "allow-foreground" {
        if args.len() != 3 {
            return Err("expected allow-foreground followed by parent and host process IDs".into());
        }
        #[cfg(windows)]
        {
            let parent_pid = args[1].parse::<u32>().map_err(|_| "invalid parent process ID")?;
            let host_pid = args[2].parse::<u32>().map_err(|_| "invalid host process ID")?;
            return windows::allow_foreground(parent_pid, host_pid);
        }
        #[cfg(not(windows))]
        return Err("Foreground authorization is available on Windows only".into());
    }
    if args.get(1).map(String::as_str) != Some("--journal") {
        return Err("expected --journal followed by an absolute path".into());
    }
    let journal = PathBuf::from(args.get(2).ok_or("missing journal path")?);
    if !journal.is_absolute() {
        return Err("journal path must be absolute".into());
    }
    #[cfg(windows)]
    {
        match mode.as_str() {
            "host" if args.len() == 3 => windows::host(&journal),
            "recover" if args.len() == 3 => windows::recover(&journal),
            "guardian" if args.len() == 5 && args[3] == "--session" => {
                windows::guardian(&journal, &args[4])
            }
            _ => Err("invalid helper arguments".into()),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (mode, journal);
        Err("Explorer desktop hosting is available on Windows only".into())
    }
}

fn main() {
    if let Err(reason) = run() {
        emit(json!({ "event": "failure", "reason": reason }));
        std::process::exit(1);
    }
}

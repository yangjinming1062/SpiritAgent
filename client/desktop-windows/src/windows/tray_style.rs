use super::*;
use crate::Palette;
use std::sync::atomic::{AtomicI32, AtomicU32, AtomicU64, Ordering};
use windows::Win32::Storage::FileSystem::{MOVE_FILE_FLAGS, MoveFileExW};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::UI::Shell::{FOLDERID_LocalAppData, KF_FLAG_DEFAULT, SHGetKnownFolderPath};
use windows::core::PCWSTR;
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LoadLibraryExW,
};
use windows_sys::Win32::System::Memory::{
    CreateFileMappingW, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile, OpenFileMappingW,
    PAGE_READWRITE, UnmapViewOfFile,
};
use windows_sys::Win32::System::SystemInformation::GetTickCount64;

// Keep the mapped layout recognized by recovery journals across a client restart.
const STYLE_MAGIC: u64 = 0x0000_0003_5354_5259;
const PLACEMENT_MAGIC: u64 = 0x0000_0001_5354_504c;
const STYLE_TIMEOUT: Duration = Duration::from_secs(15);
const RESTORE_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_COMPONENT_BYTES: u64 = 16 * 1024 * 1024;
const DISCOVER: u32 = 1;
const CACHED: u32 = 2;
const REGISTERED: u32 = 4;
const REPLAY: u32 = 8;
const TARGET: u32 = 16;
const SUBSCRIPTION_HELD: u32 = 32;
const APPLY_STYLE: u32 = 64;
const INCOMPLETE_REPLAY: u32 = 128;
const ROOT_LOST: i32 = 4;

pub(super) fn discovery_deadline() -> Instant {
    Instant::now() + STYLE_TIMEOUT
}

fn stage(flags: u32, placed: bool) -> &'static str {
    if !placed {
        "建立任务栏位置同步"
    } else if flags & APPLY_STYLE != 0 {
        "应用透明样式"
    } else if flags & TARGET != 0 && flags & SUBSCRIPTION_HELD != 0 {
        "解除任务栏诊断订阅"
    } else if flags & TARGET != 0 {
        "等待界面交接"
    } else if flags & CACHED != 0 {
        "复核已缓存任务栏"
    } else if flags & REPLAY != 0 {
        "定位交互屏任务栏"
    } else if flags & REGISTERED != 0 {
        "等待任务栏视觉树"
    } else if flags & DISCOVER != 0 {
        "登记任务栏诊断连接"
    } else {
        "查找已缓存任务栏"
    }
}

#[repr(C)]
struct State {
    magic: u64,
    host_pid: u32,
    explorer_pid: u32,
    host_created: u64,
    taskbar: u64,
    heartbeat: AtomicU64,
    active: AtomicI32,
    dark: AtomicI32,
    status: AtomicI32,
    error: AtomicI32,
    fill_count: AtomicU32,
    progress: AtomicU32,
}

const _: [(); 64] = [(); size_of::<State>()];
const _: [(); 8] = [(); std::mem::offset_of!(State, host_pid)];
const _: [(); 40] = [(); std::mem::offset_of!(State, active)];
const _: [(); 48] = [(); std::mem::offset_of!(State, status)];
const _: [(); 56] = [(); std::mem::offset_of!(State, fill_count)];
const _: [(); 60] = [(); std::mem::offset_of!(State, progress)];

#[repr(C)]
struct PlacementState {
    magic: u64,
    host_pid: u32,
    explorer_pid: u32,
    host_created: u64,
    taskbar: u64,
    sequence: AtomicI32,
    enabled: AtomicI32,
    x: AtomicI32,
    y: AtomicI32,
    width: AtomicI32,
    height: AtomicI32,
    dpi: AtomicI32,
    status: AtomicI32,
    error: AtomicI32,
    corrections: AtomicU32,
}

const _: [(); 72] = [(); size_of::<PlacementState>()];
const _: [(); 0] = [(); std::mem::offset_of!(PlacementState, magic)];
const _: [(); 8] = [(); std::mem::offset_of!(PlacementState, host_pid)];
const _: [(); 12] = [(); std::mem::offset_of!(PlacementState, explorer_pid)];
const _: [(); 16] = [(); std::mem::offset_of!(PlacementState, host_created)];
const _: [(); 24] = [(); std::mem::offset_of!(PlacementState, taskbar)];
const _: [(); 32] = [(); std::mem::offset_of!(PlacementState, sequence)];
const _: [(); 36] = [(); std::mem::offset_of!(PlacementState, enabled)];
const _: [(); 40] = [(); std::mem::offset_of!(PlacementState, x)];
const _: [(); 44] = [(); std::mem::offset_of!(PlacementState, y)];
const _: [(); 48] = [(); std::mem::offset_of!(PlacementState, width)];
const _: [(); 52] = [(); std::mem::offset_of!(PlacementState, height)];
const _: [(); 56] = [(); std::mem::offset_of!(PlacementState, dpi)];
const _: [(); 60] = [(); std::mem::offset_of!(PlacementState, status)];
const _: [(); 64] = [(); std::mem::offset_of!(PlacementState, error)];
const _: [(); 68] = [(); std::mem::offset_of!(PlacementState, corrections)];

struct Mapping {
    _handle: OwnedHandle,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
}

impl Mapping {
    fn create(name: &str, size: usize) -> Result<Self> {
        let handle = unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                null(),
                PAGE_READWRITE,
                0,
                size as u32,
                wide(name).as_ptr(),
            )
        };
        if handle.is_null() {
            return Err(failure("create native tray session"));
        }
        let handle = OwnedHandle(handle);
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            return Err("native tray session already exists".into());
        }
        Self::from_handle_sized(handle, size)
    }

    fn from_handle_sized(handle: OwnedHandle, size: usize) -> Result<Self> {
        let view = unsafe { MapViewOfFile(handle.0, FILE_MAP_ALL_ACCESS, 0, 0, size) };
        if view.Value.is_null() {
            return Err(failure("map tray style session"));
        }
        Ok(Self {
            _handle: handle,
            view,
        })
    }

    fn open(name: &str) -> Result<Option<Self>> {
        Self::open_sized(name, size_of::<State>())
    }

    fn open_sized(name: &str, size: usize) -> Result<Option<Self>> {
        let handle = unsafe { OpenFileMappingW(FILE_MAP_ALL_ACCESS, 0, wide(name).as_ptr()) };
        if handle.is_null() {
            return if unsafe { GetLastError() } == ERROR_FILE_NOT_FOUND {
                Ok(None)
            } else {
                Err(failure("open tray style session"))
            };
        }
        Self::from_handle_sized(OwnedHandle(handle), size).map(Some)
    }

    fn state(&self) -> &State {
        unsafe { &*self.view.Value.cast::<State>() }
    }

    fn placement(&self) -> &PlacementState {
        unsafe { &*self.view.Value.cast::<PlacementState>() }
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        unsafe { UnmapViewOfFile(self.view) };
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RestoreTrayStyle {
    channel: String,
    host_pid: u32,
    host_created: u64,
    target: Identity,
}

impl RestoreTrayStyle {
    pub(super) fn validate(&self, journal: &Journal) -> Result<()> {
        let prefix = format!("Local\\SpiritAgentTrayStyle-{}-", journal.session);
        if self.host_pid != journal.host_pid
            || self.host_created != journal.host_created
            || !self.channel.starts_with(&prefix)
            || self.channel.len() != prefix.len() + 16
            || !self.channel[prefix.len()..]
                .bytes()
                .all(|value| value.is_ascii_hexdigit())
            || self.target.handle == 0
            || self.target.handle > usize::MAX as u64
            || self.target.pid == 0
            || self.target.created == 0
            || !["Shell_TrayWnd", "Shell_SecondaryTrayWnd"].contains(&self.target.class.as_str())
        {
            return Err("invalid tray style recovery owner".into());
        }
        Ok(())
    }

    fn owns_style(&self, state: &State) -> bool {
        state.host_pid == self.host_pid
            && state.host_created == self.host_created
            && state.explorer_pid == self.target.pid
            && state.taskbar == self.target.handle
    }

    fn matches(&self, state: &State) -> bool {
        state.magic == STYLE_MAGIC && self.owns_style(state)
    }

    fn can_restore(&self, state: &State) -> bool {
        // Explorer can retain a mapping after its host and guardian have both exited.
        // These layouts share active/fill_count; the first reserved the progress word as zero.
        self.owns_style(state) && match state.magic {
            STYLE_MAGIC | 0x0000_0002_5354_5259 => true,
            0x0000_0001_5354_5259 => state.progress.load(Ordering::Acquire) == 0,
            _ => false,
        }
    }

    fn matches_placement(&self, state: &PlacementState) -> bool {
        state.magic == PLACEMENT_MAGIC
            && state.host_pid == self.host_pid
            && state.host_created == self.host_created
            && state.explorer_pid == self.target.pid
            && state.taskbar == self.target.handle
    }

    fn placement_channel(&self) -> String {
        format!("{}-placement", self.channel)
    }

    fn explorer_exited(&self) -> bool {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, self.target.pid) };
        if handle.is_null() {
            return unsafe { GetLastError() } == ERROR_INVALID_PARAMETER;
        }
        let owner = OwnedHandle(handle);
        (unsafe { WaitForSingleObject(owner.0, 0) } == WAIT_OBJECT_0)
            || created(owner.0).is_ok_and(|birth| birth != self.target.created)
    }

    fn released(&self, state: &State) -> bool {
        (state.fill_count.load(Ordering::Acquire) == 0
            && state.progress.load(Ordering::Acquire) & SUBSCRIPTION_HELD == 0)
            || self.explorer_exited()
    }

    pub(super) fn restore(&self) -> Result<()> {
        let mut failures = Vec::new();
        match Mapping::open_sized(&self.placement_channel(), size_of::<PlacementState>()) {
            Ok(Some(mapping)) => {
                let state = mapping.placement();
                if self.matches_placement(state) {
                    state.enabled.store(0, Ordering::Release);
                } else {
                    failures.push("tray placement recovery session changed".to_owned());
                }
            }
            Ok(None) => {}
            Err(error) => failures.push(error),
        }
        let restored = (|| {
            let Some(mapping) = Mapping::open(&self.channel)? else {
                return Ok(());
            };
            let state = mapping.state();
            if !self.can_restore(state) {
                return Err("tray style recovery session changed".into());
            }
            state.active.store(0, Ordering::Release);
            let deadline = Instant::now() + RESTORE_TIMEOUT;
            loop {
                if self.released(state) {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    return Err("系统托盘样式尚未恢复，恢复组件将继续重试。".into());
                }
                thread::sleep(Duration::from_millis(20));
            }
        })();
        if let Err(error) = restored {
            failures.push(error);
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("; "))
        }
    }
}

pub(super) struct TrayStyle {
    record: RestoreTrayStyle,
    mapping: Mapping,
    placement: Mapping,
    monitor: Bounds,
    dpi: u32,
    child: Option<Child>,
    started: Option<Instant>,
    ready: bool,
    rediscovered: bool,
    releasing_since: Option<Instant>,
    last_progress: Option<(u32, i32, i32, i32)>,
}

impl TrayStyle {
    pub(super) fn prepare(journal: &Journal, palette: Palette) -> Result<Option<Self>> {
        let Some(target) = journal.shell.first() else {
            return Ok(None);
        };
        if !target.valid() || !is_explorer(target.pid) {
            return Err("tray style requires a live Explorer taskbar".into());
        }
        let dpi = unsafe { GetDpiForWindow(target.window()) };
        if !(48..=960).contains(&dpi) {
            return Err("native tray DPI is unavailable".into());
        }
        let library = component_path()?;
        emit(json!({ "event": "warning", "notify": false, "reason": format!(
            "托盘组件 {}，Explorer PID {}", library.file_name().unwrap_or_default().to_string_lossy(), target.pid
        ) }));
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos() as u64;
        let record = RestoreTrayStyle {
            channel: format!("Local\\SpiritAgentTrayStyle-{}-{nonce:016x}", journal.session),
            host_pid: journal.host_pid,
            host_created: journal.host_created,
            target: target.clone(),
        };
        record.validate(journal)?;
        let mapping = Mapping::create(&record.channel, size_of::<State>())?;
        unsafe {
            mapping.view.Value.cast::<State>().write(State {
                magic: STYLE_MAGIC,
                host_pid: journal.host_pid,
                explorer_pid: target.pid,
                host_created: journal.host_created,
                taskbar: target.handle,
                heartbeat: AtomicU64::new(GetTickCount64()),
                active: AtomicI32::new(1),
                dark: AtomicI32::new(i32::from(palette == Palette::Night)),
                status: AtomicI32::new(0),
                error: AtomicI32::new(0),
                fill_count: AtomicU32::new(0),
                progress: AtomicU32::new(0),
            });
        }
        let placement = Mapping::create(&record.placement_channel(), size_of::<PlacementState>())?;
        unsafe {
            placement.view.Value.cast::<PlacementState>().write(PlacementState {
                magic: PLACEMENT_MAGIC,
                host_pid: journal.host_pid,
                explorer_pid: target.pid,
                host_created: journal.host_created,
                taskbar: target.handle,
                sequence: AtomicI32::new(0),
                enabled: AtomicI32::new(0),
                x: AtomicI32::new(0),
                y: AtomicI32::new(0),
                width: AtomicI32::new(0),
                height: AtomicI32::new(0),
                dpi: AtomicI32::new(0),
                status: AtomicI32::new(0),
                error: AtomicI32::new(0),
                corrections: AtomicU32::new(0),
            });
        }
        Ok(Some(Self {
            record,
            mapping,
            placement,
            monitor: journal.desktop_bounds,
            dpi,
            child: None,
            started: None,
            ready: false,
            rediscovered: false,
            releasing_since: None,
            last_progress: None,
        }))
    }

    pub(super) fn record(&self) -> RestoreTrayStyle {
        self.record.clone()
    }

    pub(super) fn matches_target(&self, shell: &[Identity]) -> bool {
        let flags = self.mapping.state().progress.load(Ordering::Acquire);
        let retry_replay =
            !self.rediscovered && flags & (INCOMPLETE_REPLAY | TARGET) == INCOMPLETE_REPLAY;
        self.releasing_since.is_none()
            && !retry_replay
            && self.mapping.state().status.load(Ordering::Acquire) != ROOT_LOST
            && self.record.target.valid()
            && shell
                .first()
                .is_some_and(|target| target.same_window(&self.record.target))
    }

    pub(super) fn needs_rediscovery(&self, shell: &[Identity]) -> Result<bool> {
        let same = shell
            .first()
            .is_some_and(|target| target.same_window(&self.record.target));
        if same && self.releasing_since.is_none() {
            let error = self.mapping.state().error.load(Ordering::Acquire) as u32;
            emit(
                json!({ "event": "warning", "notify": false, "reason": format!("交互屏任务栏需要重新发现，HRESULT=0x{error:08x}") }),
            );
        }
        if same && self.rediscovered && !self.ready {
            return Err("Explorer 的任务栏重新建立后，视觉树再次失去连接。".into());
        }
        Ok(same)
    }

    pub(super) fn release_for_rebind(&mut self, deadline: Option<Instant>) -> Result<bool> {
        self.set_placement(None)?;
        let state = self.mapping.state();
        state.active.store(0, Ordering::Release);
        let started = self.releasing_since.get_or_insert_with(Instant::now);
        if self.record.released(state) {
            return Ok(true);
        }
        if Instant::now() >= deadline.unwrap_or(*started + RESTORE_TIMEOUT) {
            return Err("系统托盘尚未完成上一轮恢复。".into());
        }
        Ok(false)
    }

    pub(super) fn set_placement(&self, bounds: Option<Bounds>) -> Result<()> {
        let state = self.placement.placement();
        if !self.record.matches_placement(state) || !self.record.matches(self.mapping.state()) {
            return Err("native tray placement session changed".into());
        }
        let Some(bounds) = bounds else {
            state.enabled.store(0, Ordering::Release);
            return Ok(());
        };
        self.require_placement_environment()?;
        let dpi = unsafe { GetDpiForWindow(self.record.target.window()) };
        if !bounds.valid() || !(48..=960).contains(&dpi) || !self.record.target.valid()
            || self.mapping.state().active.load(Ordering::Acquire) != 1
        {
            return Err("native tray placement target changed".into());
        }
        if state.sequence.load(Ordering::Acquire) & 1 != 0 {
            return Err("native tray placement publication was interrupted".into());
        }
        if state.enabled.load(Ordering::Acquire) == 1
            && state.x.load(Ordering::Relaxed) == bounds.x
            && state.y.load(Ordering::Relaxed) == bounds.y
            && state.width.load(Ordering::Relaxed) == bounds.width
            && state.height.load(Ordering::Relaxed) == bounds.height
            && state.dpi.load(Ordering::Relaxed) == dpi as i32
        {
            return Ok(());
        }
        state.sequence.fetch_add(1, Ordering::AcqRel);
        state.x.store(bounds.x, Ordering::Relaxed);
        state.y.store(bounds.y, Ordering::Relaxed);
        state.width.store(bounds.width, Ordering::Relaxed);
        state.height.store(bounds.height, Ordering::Relaxed);
        state.dpi.store(dpi as i32, Ordering::Relaxed);
        state.enabled.store(1, Ordering::Relaxed);
        state.sequence.fetch_add(1, Ordering::Release);
        Ok(())
    }

    fn require_placement_environment(&self) -> Result<()> {
        if unsafe { GetDpiForWindow(self.record.target.window()) } != self.dpi
            || monitor_bounds(self.monitor).is_err()
        {
            self.placement.placement().enabled.store(0, Ordering::Release);
            return Err("系统托盘所在屏幕或缩放比例已变化，请重新进入桌面模式。".into());
        }
        Ok(())
    }

    pub(super) fn placement_ready(&self) -> bool {
        let state = self.mapping.state();
        let placement = self.placement.placement();
        self.record.matches(state)
            && self.record.matches_placement(placement)
            && self.require_placement_environment().is_ok()
            && state.active.load(Ordering::Acquire) == 1
            && state.status.load(Ordering::Acquire) == 1
            && state.fill_count.load(Ordering::Acquire) > 0
            && placement.status.load(Ordering::Acquire) == 1
    }

    pub(super) fn begin(&mut self, rediscovered: bool) -> Result<()> {
        if self.started.is_some() {
            return Err("native tray style component has already started".into());
        }
        let child = ProcessCommand::new(std::env::current_exe().map_err(|error| error.to_string())?)
            .args([
                "tray-style-attach",
                &self.record.target.pid.to_string(),
                &self.record.channel,
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("start native tray style component: {error}"))?;
        self.child = Some(child);
        self.started = Some(Instant::now());
        self.rediscovered = rediscovered;
        Ok(())
    }

    pub(super) fn renew(&self) {
        self.mapping
            .state()
            .heartbeat
            .store(unsafe { GetTickCount64() }, Ordering::Release);
    }

    pub(super) fn poll_ready(&mut self, apply: bool, deadline: Option<Instant>) -> Result<bool> {
        let state = self.mapping.state();
        if !self.record.matches(state) {
            return Err("native tray style owner changed".into());
        }
        self.renew();
        let status = state.status.load(Ordering::Acquire);
        let placement = self.placement.placement();
        if !self.record.matches_placement(placement) {
            return Err("native tray placement owner changed".into());
        }
        let placement_status = placement.status.load(Ordering::Acquire);
        let flags = state.progress.load(Ordering::Acquire);
        let started = self
            .started
            .ok_or("native tray style component has not started")?;
        let deadline = deadline.unwrap_or(started + STYLE_TIMEOUT);
        let phase = stage(flags, placement_status == 1);
        let error = if placement_status < 0 {
            placement.error.load(Ordering::Acquire)
        } else {
            state.error.load(Ordering::Acquire)
        };
        let progress = (flags, status, placement_status, error);
        if self.last_progress != Some(progress) {
            emit(
                json!({ "event": "warning", "notify": false, "reason": format!(
                "托盘 {phase} +{}ms 缓存={} 登记={} 回放={} 目标={} 样式={status} 定位={placement_status} HRESULT=0x{:08x}",
                started.elapsed().as_millis(), flags & CACHED != 0, flags & REGISTERED != 0, flags & REPLAY != 0,
                flags & TARGET != 0, error as u32
            ) }),
            );
            self.last_progress = Some(progress);
        }
        if placement_status < 0 || status < 0 {
            let (failed_stage, error) = if placement_status < 0 {
                ("同步任务栏位置", placement.error.load(Ordering::Acquire))
            } else {
                (phase, state.error.load(Ordering::Acquire))
            };
            return Err(format!(
                "系统托盘未就绪：{failed_stage}失败（0x{:08x}）。",
                error as u32
            ));
        }
        if status == ROOT_LOST {
            return Ok(false);
        }
        if (0..=1).contains(&status)
            && flags & (TARGET | SUBSCRIPTION_HELD) == TARGET
            && placement_status == 1
        {
            self.require_placement_environment()?;
            if !apply {
                return Ok(true);
            }
            if status == 1 && state.fill_count.load(Ordering::Acquire) > 0 {
                self.ready = true;
                return Ok(true);
            }
            if flags & APPLY_STYLE == 0 && Instant::now() < deadline {
                state.progress.fetch_or(APPLY_STYLE, Ordering::AcqRel);
            }
        }
        if self.ready || ![0, 1].contains(&status) || ![0, 1].contains(&placement_status) {
            return Err("系统托盘透明样式已失效。".into());
        }
        let stopped = self
            .child
            .as_mut()
            .map(Child::try_wait)
            .transpose()
            .map_err(|error| format!("query native tray style component: {error}"))?
            .flatten()
            .is_some();
        if stopped {
            if let Some(output) = self.child.as_mut().and_then(|child| child.stdout.take()) {
                let mut detail = String::new();
                output
                    .take(4096)
                    .read_to_string(&mut detail)
                    .map_err(|error| error.to_string())?;
                if let Ok(reply) = serde_json::from_str::<serde_json::Value>(&detail) {
                    if let Some(reason) = reply.get("reason").and_then(|value| value.as_str()) {
                        return Err(format!("系统托盘未就绪：{phase}，{reason}"));
                    }
                }
            }
        }
        if stopped || Instant::now() >= deadline {
            let reason = if stopped {
                "组件已退出"
            } else {
                "等待超时"
            };
            let raw = state.error.load(Ordering::Acquire);
            let detail = if raw == 0 {
                String::new()
            } else {
                format!("，0x{:08x}", raw as u32)
            };
            return Err(format!(
                "系统托盘未就绪：{phase}，{reason}（{} 毫秒{detail}）。",
                started.elapsed().as_millis()
            ));
        }
        Ok(false)
    }

    pub(super) fn set_palette(&self, palette: Palette) {
        self.mapping
            .state()
            .dark
            .store(i32::from(palette == Palette::Night), Ordering::Release);
    }

    pub(super) fn heartbeat(&mut self, palette: Palette) -> Result<()> {
        if self.releasing_since.is_some() || !self.record.target.valid() {
            return Ok(());
        }
        self.require_placement_environment()?;
        self.set_palette(palette);
        self.poll_ready(true, None)?;
        Ok(())
    }
}

impl Drop for TrayStyle {
    fn drop(&mut self) {
        self.placement.placement().enabled.store(0, Ordering::Release);
        let state = self.mapping.state();
        state.active.store(0, Ordering::Release);
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    file: String,
}

fn read_component(path: &Path) -> Result<Option<Vec<u8>>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("read native tray style component metadata: {error}")),
    };
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() == 0
        || metadata.len() > MAX_COMPONENT_BYTES
    {
        return Err("native tray style component is not a bounded regular file".into());
    }
    read_state(path, MAX_COMPONENT_BYTES)
}

fn local_cache() -> Result<PathBuf> {
    let raw = unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT, None) }
        .map_err(|error| format!("resolve native tray style cache: {error}"))?;
    let value = unsafe { raw.to_string() };
    unsafe { CoTaskMemFree(Some(raw.0.cast())) };
    let path = PathBuf::from(value.map_err(|error| error.to_string())?);
    if !path.is_absolute() {
        return Err("native tray style cache requires an absolute local profile path".into());
    }
    Ok(path.join("SpiritAgent").join("native").join("tray-style"))
}

// 缓存只保留当前构建。已映射的旧目录删不掉，留到 Explorer 释放后再清。
fn prune_cache(current: &Path) {
    let Some(root) = current.parent() else {
        return;
    };
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.path() == current || !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let _ = fs::remove_dir_all(entry.path());
    }
}

fn cache_component(file: &str, bytes: &[u8]) -> Result<PathBuf> {
    let mut fingerprint = DefaultHasher::new();
    bytes.hash(&mut fingerprint);
    let stem = Path::new(file)
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or("invalid native tray style cache filename")?;
    let directory = local_cache()?.join(format!("{stem}-{:016x}", fingerprint.finish()));
    let library = directory.join(file);
    if let Some(cached) = read_component(&library)? {
        if cached != bytes {
            return Err("native tray style cache differs from the selected component".into());
        }
        prune_cache(&directory);
        return Ok(library);
    }
    fs::create_dir_all(&directory)
        .map_err(|error| format!("create native tray style cache: {error}"))?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let temporary = directory.join(format!(".{file}.{}-{nonce:x}.tmp", unsafe {
        GetCurrentProcessId()
    }));
    let mut pending = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("create native tray style cache temporary file: {error}"))?;
    let published = (|| {
        pending
            .write_all(bytes)
            .map_err(|error| format!("write native tray style cache: {error}"))?;
        pending
            .sync_all()
            .map_err(|error| format!("sync native tray style cache: {error}"))?;
        drop(pending);
        let source = wide(&temporary.to_string_lossy());
        let destination = wide(&library.to_string_lossy());
        // 不替换已映射的模块；竞争发布者只能复用字节完全相同的成品。
        let moved = unsafe {
            MoveFileExW(
                PCWSTR(source.as_ptr()),
                PCWSTR(destination.as_ptr()),
                MOVE_FILE_FLAGS(0),
            )
        };
        let cached = read_component(&library)?;
        if cached.as_deref() != Some(bytes) {
            return Err(match moved {
                Ok(()) => "native tray style cache differs after publication".into(),
                Err(error) => format!("publish native tray style cache: {error}"),
            });
        }
        Ok(library)
    })();
    let cleanup = fs::remove_file(&temporary);
    if let Err(error) = cleanup {
        if error.kind() != std::io::ErrorKind::NotFound && published.is_ok() {
            return Err(format!("remove native tray style cache temporary file: {error}"));
        }
    }
    let library = published?;
    prune_cache(&directory);
    Ok(library)
}

fn component_path() -> Result<PathBuf> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let folder = executable
        .parent()
        .ok_or("tray style component folder is missing")?;
    let bytes = read_state(&folder.join("desktop-tray-style.json"), 4096)?
        .ok_or("系统托盘透明组件缺失，请重新构建或安装客户端。")?;
    let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    let hash = manifest
        .file
        .strip_prefix("desktop-tray-style-")
        .and_then(|name| name.strip_suffix(".dll"))
        .ok_or("invalid tray style filename")?;
    if hash.len() != 32
        || !hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("invalid tray style manifest".into());
    }
    let library = folder.join(&manifest.file);
    let component = read_component(&library)?
        .ok_or("系统托盘透明组件缺失，请重新构建或安装客户端。")?;
    cache_component(&manifest.file, &component)
}

pub(super) fn attach(explorer_pid: u32, channel: &str) -> Result<()> {
    if channel.len() > 220 || !channel.starts_with("Local\\SpiritAgentTrayStyle-") {
        return Err("invalid tray style channel".into());
    }
    let mapping = Mapping::open(channel)?.ok_or("tray style session is missing")?;
    let state = mapping.state();
    if state.magic != STYLE_MAGIC
        || state.explorer_pid != explorer_pid
        || state.host_pid != actual_parent()?
        || !is_explorer(explorer_pid)
        || !process(state.host_pid)
            .and_then(|owner| created(owner.0))
            .is_ok_and(|birth| birth == state.host_created)
    {
        return Err("tray style process ownership changed".into());
    }
    let library = component_path()?;
    let module = unsafe {
        LoadLibraryExW(
            wide(&library.to_string_lossy()).as_ptr(),
            null_mut(),
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
        )
    };
    if module.is_null() {
        return Err(failure("load native tray style component"));
    }
    let address = unsafe { GetProcAddress(module, c"SpiritAgentAttach".as_ptr().cast()) }
        .ok_or("native tray style entry is missing")?;
    let initialize: unsafe extern "system" fn(u32, *const u16) -> i32 =
        unsafe { std::mem::transmute(address) };
    let result = unsafe { initialize(explorer_pid, wide(channel).as_ptr()) };
    if result < 0 {
        if state.active.load(Ordering::Acquire) == 1 {
            state.error.store(result, Ordering::Release);
            state.status.store(-1, Ordering::Release);
        }
        return Err(format!(
            "native tray style initialization failed: 0x{:08x}",
            result as u32,
        ));
    }
    Ok(())
}

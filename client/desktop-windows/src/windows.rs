use crate::{Bounds, Command, DockPreviewLayout, Palette, Result, TrayLayout, WindowRole, WindowSpec, commands, emit};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::{size_of, zeroed};
use std::os::windows::{
    io::{AsRawHandle, FromRawHandle, OwnedHandle as KernelHandle},
    process::CommandExt,
};
use std::path::{Path, PathBuf};
use std::process::{Child, Command as ProcessCommand, Stdio};
use std::ptr::{null, null_mut};
use std::sync::{Arc, mpsc::{TryRecvError, channel}};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTONULL, MONITORINFO, MonitorFromPoint,
    MonitorFromRect, MonitorFromWindow, ScreenToClient,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::UI::HiDpi::*;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const MAX_JOURNAL_BYTES: u64 = 1_048_576;
const LEASE_DURATION: Duration = Duration::from_secs(10);
const OVERLAY_GEOMETRY_TIMEOUT: Duration = Duration::from_secs(2);
const DESKTOP_LAYER_TIMEOUT: Duration = Duration::from_secs(2);
const HOTKEY_ID: i32 = 0x5341;
const NON_RUDE_PROPERTY: &str = "NonRudeHWND";

mod workspace;
use workspace::{RestoreAppBar, Workspace};
mod layers;
use layers::DesktopLayers;
mod events;
use events::WinEvents;
mod applications;
use applications::Applications;
mod jump_lists;
mod regions;
use regions::SavedRegion;
mod tray;
use tray::Tray;
mod tray_placement;
use tray_placement::RestoreTrayPlacement;
mod tray_style;
use tray_style::{RestoreTrayStyle, TrayStyle};
mod command;
mod dock_preview;
mod geometry;
mod identity;
mod journal;
mod session;
mod wallpaper;
use command::{execute_command, interrupt_session};
pub(crate) use geometry::{monitor_bounds, rectangle, window_on_display};
pub(crate) use identity::{
    Identity, actual_parent, class_name, created, explorer_program, is_explorer, normalize_target, owned_by,
    process, process_image, system_popup, window_pid,
};
pub(crate) use journal::{
    Journal, JournalPhase, RestoreWindow, SessionSignals, atomic_write, read_journal, read_state, sidecar,
};
use session::Session;
pub use geometry::display_bounds;
pub use identity::allow_foreground;
pub(crate) use wallpaper::refresh_static_wallpaper;

pub fn tray_probe(handle: u64) -> Result<()> {
    tray::probe(handle)
}

pub fn tray_style_attach(pid: u32, channel: &str) -> Result<()> {
    tray_style::attach(pid, channel)
}

pub(crate) fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

pub(crate) fn foreground_window() -> HWND {
    unsafe { GetForegroundWindow() }
}

pub(crate) fn failure(operation: &str) -> String {
    format!("{operation}: Windows error {}", unsafe { GetLastError() })
}

fn require_deadline(deadline: Instant) -> Result<()> {
    if Instant::now() >= deadline {
        return Err("桌面请求已过期。".into());
    }
    Ok(())
}

pub(crate) struct OwnedHandle(HANDLE);

pub(crate) struct Event(KernelHandle);

impl Event {
    fn new(name: Option<&[u16]>, manual_reset: bool) -> Result<Self> {
        let handle = unsafe { CreateEventW(null(), manual_reset.into(), 0, name.map_or(null(), <[u16]>::as_ptr)) };
        if handle.is_null() {
            return Err(failure("CreateEventW"));
        }
        Ok(Self(unsafe { KernelHandle::from_raw_handle(handle) }))
    }

    pub(crate) fn set(&self) -> Result<()> {
        if unsafe { SetEvent(self.raw()) } == 0 {
            return Err(failure("SetEvent"));
        }
        Ok(())
    }

    fn signalled(&self) -> Result<bool> {
        match unsafe { WaitForSingleObject(self.raw(), 0) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(failure("read desktop event")),
        }
    }

    fn raw(&self) -> HANDLE {
        self.0.as_raw_handle()
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

pub(crate) struct MutexGuard(OwnedHandle);

impl MutexGuard {
    fn exclusive(name: &str) -> Result<Self> {
        let handle = unsafe { CreateMutexW(null(), 1, wide(name).as_ptr()) };
        if handle.is_null() {
            return Err(failure("CreateMutexW"));
        }
        let owned = OwnedHandle(handle);
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            return Err("another desktop host or restoration is active".into());
        }
        Ok(Self(owned))
    }

    fn restoration() -> Result<Self> {
        let handle =
            unsafe { CreateMutexW(null(), 0, wide("Local\\SpiritAgentDesktopRestore").as_ptr()) };
        if handle.is_null() {
            return Err(failure("CreateMutexW restoration"));
        }
        let owned = OwnedHandle(handle);
        let result = unsafe { WaitForSingleObject(handle, 5_000) };
        if result != WAIT_OBJECT_0 && result != WAIT_ABANDONED {
            return Err("timed out acquiring desktop restoration".into());
        }
        Ok(Self(owned))
    }
}

impl Drop for MutexGuard {
    fn drop(&mut self) {
        unsafe {
            ReleaseMutex(self.0.0);
        }
    }
}

unsafe extern "system" fn collect_window(window: HWND, data: LPARAM) -> i32 {
    let windows = unsafe { &mut *(data as *mut Vec<HWND>) };
    windows.push(window);
    1
}

pub(crate) fn top_windows() -> Result<Vec<HWND>> {
    let mut windows = Vec::new();
    if unsafe { EnumWindows(Some(collect_window), &mut windows as *mut _ as LPARAM) } == 0 {
        return Err(failure("EnumWindows"));
    }
    Ok(windows)
}

pub(crate) fn child(window: HWND, class: &str) -> HWND {
    unsafe { FindWindowExW(window, null_mut(), wide(class).as_ptr(), null()) }
}

pub(crate) fn shell_windows(display: Bounds) -> Result<Vec<Identity>> {
    let shell = unsafe { GetShellWindow() };
    if shell.is_null() || !is_explorer(window_pid(shell)) {
        return Err("Windows Explorer is not the active desktop shell".into());
    }
    let shell_pid = window_pid(shell);
    let mut captured = Vec::new();
    for window in top_windows()? {
        if window_pid(window) != shell_pid {
            continue;
        }
        if ["Shell_TrayWnd", "Shell_SecondaryTrayWnd"].contains(&class_name(window).as_str())
            && tray::on_display(window, display)?
        {
            if !captured.is_empty() {
                return Err("multiple taskbars occupy the interaction display".into());
            }
            captured.push(Identity::capture(window)?);
        }
    }
    Ok(captured)
}

pub(crate) fn worker() -> Result<Identity> {
    let progman = unsafe { FindWindowW(wide("Progman").as_ptr(), null()) };
    let shell = unsafe { GetShellWindow() };
    if progman.is_null()
        || shell.is_null()
        || window_pid(progman) != window_pid(shell)
        || !is_explorer(window_pid(progman))
    {
        return Err("Explorer desktop is unavailable".into());
    }
    // 图标层跨所有显示器共享，必须保留原窗口及其输入和显示偏好。
    let mut layers = top_windows()?;
    unsafe { EnumChildWindows(progman, Some(collect_window), &mut layers as *mut _ as LPARAM) };
    for window in layers {
        if window_pid(window) != window_pid(shell)
            || !["Progman", "WorkerW"].contains(&class_name(window).as_str())
            || unsafe { IsWindowEnabled(window) } == 0
        {
            continue;
        }
        let view = child(window, "SHELLDLL_DefView");
        if !view.is_null()
            && window_pid(view) == window_pid(shell)
            && unsafe { GetParent(view) } == window
            && !child(view, "SysListView32").is_null()
        {
            return Identity::capture(window);
        }
    }
    Err("Explorer did not expose the desktop icon parent layer".into())
}

pub(crate) fn visibility(window: &Identity, visible: bool) -> Result<()> {
    if !window.valid() {
        return Err("window identity changed before visibility update".into());
    }
    if (unsafe { IsWindowVisible(window.window()) } != 0) == visible {
        return Ok(());
    }
    if unsafe {
        SetWindowPos(
            window.window(),
            null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE
                | SWP_NOSIZE
                | SWP_NOZORDER
                | SWP_NOACTIVATE
                | SWP_ASYNCWINDOWPOS
                | if visible {
                    SWP_SHOWWINDOW
                } else {
                    SWP_HIDEWINDOW
                },
        )
    } == 0
    {
        return Err(failure("update desktop window visibility"));
    }
    let deadline = Instant::now() + Duration::from_millis(1_500);
    while Instant::now() < deadline {
        if !window.valid() {
            return Err("window was destroyed during visibility update".into());
        }
        if (unsafe { IsWindowVisible(window.window()) } != 0) == visible {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(25));
    }
    Err("window visibility update timed out".into())
}

fn destroy_host_window(window: HWND) {
    if unsafe { IsWindow(window) != 0 && DestroyWindow(window) == 0 && IsWindow(window) != 0 } {
        // The WndProc still points at Rust-owned state. Exit before releasing that state.
        emit(json!({ "event": "failure", "reason": failure("destroy desktop helper window") }));
        std::process::exit(1);
    }
}

pub(crate) fn set_long(window: HWND, index: i32, value: isize) -> Result<()> {
    unsafe {
        SetLastError(0);
    }
    if unsafe { SetWindowLongPtrW(window, index, value) } == 0 && unsafe { GetLastError() } != 0 {
        return Err(failure("SetWindowLongPtrW"));
    }
    Ok(())
}

pub(crate) fn set_parent(window: HWND, parent: HWND) -> Result<()> {
    unsafe {
        SetLastError(0);
    }
    if unsafe { SetParent(window, parent) }.is_null() && unsafe { GetLastError() } != 0 {
        return Err(failure("SetParent"));
    }
    let expected = if parent.is_null() {
        unsafe { GetDesktopWindow() }
    } else {
        parent
    };
    // GetParent 根据 WS_CHILD / WS_POPUP 返回不同结果，GA_PARENT 只核验实际父层。
    if unsafe { GetAncestor(window, GA_PARENT) } != expected {
        return Err("desktop window parent did not settle".into());
    }
    Ok(())
}

pub(crate) fn set_non_rude(window: HWND, value: u64) -> Result<()> {
    let value = usize::try_from(value).map_err(|_| "invalid desktop non-fullscreen property")?;
    let property = wide(NON_RUDE_PROPERTY);
    if value == 0 {
        unsafe { RemovePropW(window, property.as_ptr()) };
    } else if unsafe { SetPropW(window, property.as_ptr(), value as HANDLE) } == 0 {
        return Err(failure("set desktop non-fullscreen property"));
    }
    if unsafe { GetPropW(window, property.as_ptr()) } as usize != value {
        return Err("desktop non-fullscreen property did not settle".into());
    }
    Ok(())
}

pub(crate) fn move_window(window: HWND, parent: HWND, bounds: Bounds) -> Result<()> {
    let mut point = POINT {
        x: bounds.x,
        y: bounds.y,
    };
    if !parent.is_null() && unsafe { ScreenToClient(parent, &mut point) } == 0 {
        return Err(failure("ScreenToClient"));
    }
    if unsafe {
        SetWindowPos(
            window,
            null_mut(),
            point.x,
            point.y,
            bounds.width,
            bounds.height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED,
        )
    } == 0
    {
        return Err(failure("SetWindowPos"));
    }
    let actual = rectangle(window)?;
    if actual.x.abs_diff(bounds.x) > 2
        || actual.y.abs_diff(bounds.y) > 2
        || actual.width != bounds.width
        || actual.height != bounds.height
    {
        return Err("desktop geometry changed during cross-process DPI attachment".into());
    }
    Ok(())
}

fn attach_background(saved: &RestoreWindow, layers: &DesktopLayers, bounds: Bounds) -> Result<()> {
    if !saved.identity.valid() || !layers.valid() {
        return Err("desktop attachment window identity changed".into());
    }
    let window = saved.identity.window();
    let layer = layers.background_parent().window();
    let original_dpi = unsafe { GetWindowDpiAwarenessContext(window) };
    if original_dpi.is_null()
        || unsafe {
            AreDpiAwarenessContextsEqual(original_dpi, GetWindowDpiAwarenessContext(layer))
        } == 0
    {
        return Err(
            "Electron and Explorer DPI awareness differ; desktop hosting was rejected".into(),
        );
    }
    let style = (saved.style as u32
        & !(WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_CLIPSIBLINGS))
        | WS_CHILD;
    set_long(window, GWL_STYLE, style as isize)?;
    set_long(
        window,
        GWL_EXSTYLE,
        ((saved.ex_style as u32 & !(WS_EX_APPWINDOW | WS_EX_TOPMOST))
            | WS_EX_TRANSPARENT
            | WS_EX_NOACTIVATE
            | if layers.layered { WS_EX_LAYERED } else { 0 }) as isize,
    )?;
    if layers.layered && unsafe { SetLayeredWindowAttributes(window, 0, 255, LWA_ALPHA) } == 0 {
        return Err(failure("enable wallpaper composition below desktop icons"));
    }
    set_parent(window, layer)?;
    if unsafe { AreDpiAwarenessContextsEqual(original_dpi, GetWindowDpiAwarenessContext(window)) }
        == 0
    {
        return Err("Electron DPI awareness changed after Explorer attachment".into());
    }
    move_window(window, layer, bounds)?;
    let mut client: RECT = unsafe { zeroed() };
    if unsafe { GetClientRect(window, &mut client) } == 0 {
        return Err(failure("GetClientRect"));
    }
    if client.right - client.left != bounds.width || client.bottom - client.top != bounds.height {
        return Err(format!(
            "desktop client area does not fill its monitor: {}x{} instead of {}x{} (style {:#x}, ex-style {:#x})",
            client.right - client.left,
            client.bottom - client.top,
            bounds.width,
            bounds.height,
            unsafe { GetWindowLongPtrW(window, GWL_STYLE) },
            unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) },
        ));
    }
    let mut ui_state = 0;
    if unsafe {
        SendMessageTimeoutW(
            layer,
            WM_QUERYUISTATE,
            0,
            0,
            SMTO_ABORTIFHUNG,
            1_000,
            &mut ui_state,
        )
    } == 0
    {
        return Err(failure("Explorer UI state query"));
    }
    let mut result = 0;
    let clear =
        (UIS_CLEAR as usize) | (((UISF_ACTIVE | UISF_HIDEACCEL | UISF_HIDEFOCUS) as usize) << 16);
    let set = (UIS_SET as usize) | (ui_state << 16);
    for state in [clear, set] {
        if unsafe {
            SendMessageTimeoutW(
                window,
                WM_UPDATEUISTATE,
                state,
                0,
                SMTO_ABORTIFHUNG,
                1_000,
                &mut result,
            )
        } == 0
        {
            return Err(failure("desktop UI state synchronization"));
        }
    }
    visibility(&saved.identity, true)?;
    Ok(())
}

fn attach_overlay(saved: &RestoreWindow, bounds: Bounds) -> Result<()> {
    if !saved.identity.valid() {
        return Err("desktop window identity changed".into());
    }
    let window = saved.identity.window();
    // 整屏交互层仍是桌面，不能触发 Shell 的全屏勿扰与任务栏降层。
    set_non_rude(window, 1)?;
    let mouse_passthrough =
        unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32 & WS_EX_TRANSPARENT;
    set_long(
        window,
        GWL_STYLE,
        (saved.style as u32 & !WS_CHILD | WS_POPUP) as isize,
    )?;
    set_parent(window, null_mut())?;
    set_long(
        window,
        GWL_EXSTYLE,
        ((saved.ex_style as u32 & !(WS_EX_APPWINDOW | WS_EX_TRANSPARENT | WS_EX_TOPMOST))
            | WS_EX_TOOLWINDOW
            | mouse_passthrough) as isize,
    )?;
    if unsafe {
        SetWindowPos(
            window,
            HWND_NOTOPMOST,
            bounds.x,
            bounds.y,
            bounds.width,
            bounds.height,
            SWP_NOACTIVATE | SWP_FRAMECHANGED,
        )
    } == 0
    {
        return Err(failure("set desktop top-level window"));
    }
    Ok(())
}

fn restore_record(path: &Path, journal: &Journal) -> Result<()> {
    let mut failures = Vec::new();
    if !matches!(journal.phase, JournalPhase::Prepared) {
        if let Some(style) = &journal.tray_style {
            if let Err(error) = style.restore() {
                failures.push(error);
            }
        }
    }
    if matches!(journal.phase, JournalPhase::Attaching) {
        if let Some(appbar) = &journal.appbar {
            if let Err(error) = appbar.restore() {
                failures.push(error);
            }
        }
        // 先恢复系统界面，避免应用窗口复位阻断桌面可用性。
        for saved in &journal.tray_placements {
            if let Err(error) = saved.restore() {
                failures.push(error);
            }
        }
        for saved in &journal.regions {
            if journal.shell.iter().any(|identity| identity.handle == saved.identity.handle)
                && !is_explorer(saved.identity.pid)
            {
                continue;
            }
            if let Err(error) = journal.restore_region(saved) {
                failures.push(error);
            }
        }
        for item in &journal.shell {
            if !item.valid()
                || !is_explorer(item.pid)
                || !["Shell_TrayWnd", "Shell_SecondaryTrayWnd"]
                .contains(&item.class.as_str())
            {
                continue;
            }
            if let Err(error) = visibility(item, item.visible) {
                failures.push(error);
            }
        }
        for saved in &journal.windows {
            if !saved.identity.valid() {
                continue;
            }
            let window = saved.identity.window();
            if let Err(error) = visibility(&saved.identity, false) {
                failures.push(error);
            }
            let parent = saved.parent as usize as HWND;
            // 先从 Explorer 摘除子窗，再撤销子窗和分层样式。
            let result = set_parent(window, parent)
                .and_then(|()| set_long(window, GWL_STYLE, saved.style as isize))
                .and_then(|()| set_long(window, GWL_EXSTYLE, saved.ex_style as isize))
                .and_then(|()| move_window(window, parent, saved.bounds))
                .and_then(|()| {
                    // 置顶属性属于层序状态，仅恢复 GWL_EXSTYLE 不能清除其残留。
                    if unsafe {
                        SetWindowPos(
                            window,
                            if saved.ex_style as u32 & WS_EX_TOPMOST != 0 {
                                HWND_TOPMOST
                            } else {
                                HWND_NOTOPMOST
                            },
                            0,
                            0,
                            0,
                            0,
                            SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                        )
                    } == 0
                    {
                        return Err(failure("restore desktop window topmost state"));
                    }
                    Ok(())
                });
            if let Err(error) = result {
                failures.push(error);
            }
            if let Some(value) = saved.non_rude {
                if let Err(error) = set_non_rude(window, value) {
                    failures.push(error);
                }
            }
            if let Err(error) = visibility(&saved.identity, saved.identity.visible) {
                failures.push(error);
            }
        }
        if let Err(error) = wallpaper::redraw_released_display(journal.desktop_bounds) {
            failures.push(error);
        }
        if failures.is_empty() {
            if let Err(error) = wallpaper::reload_after_release() {
                log_restoration_diagnostic(path, &error);
            }
        }
    }
    if !failures.is_empty() {
        return Err(failures.join("; "));
    }
    Ok(())
}

fn finish_restoration(path: &Path, signals: &SessionSignals) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("remove restored journal: {error}")),
    }
    signals.finished.set()
}

pub(crate) fn restore_session(
    path: &Path,
    expected: &Journal,
    signals: &SessionSignals,
    live_host: bool,
    reason: Option<&str>,
) -> Result<()> {
    let _lock = MutexGuard::restoration()?;
    if signals.finished.signalled()? {
        return Ok(());
    }
    let first_request = !signals.restoring.signalled()?;
    signals.restoring.set()?;
    let journal = read_journal(path);
    if matches!(&journal, Ok(Some(saved)) if !saved.same_session(expected)) {
        return Err("restoration session changed".into());
    }
    if let Some(reason) = reason.filter(|_| first_request) {
        if let Err(error) = atomic_write(&sidecar(path, ".interrupted"), reason.as_bytes()) {
            log_restoration_diagnostic(path, &format!("interruption marker: {error}"));
        }
    }

    let on_disk = match journal {
        Ok(Some(saved)) => Some(saved),
        Ok(None) if live_host => {
            log_restoration_diagnostic(path, "desktop journal is missing; restoring from the live host record");
            None
        }
        Err(error) if live_host => {
            log_restoration_diagnostic(path, &format!("{error}; restoring from the live host record"));
            None
        }
        Ok(None) => return Err("desktop journal is missing before restoration".into()),
        Err(error) => return Err(error),
    };
    let record = if live_host { expected } else { on_disk.as_ref().ok_or("desktop journal is missing")? };
    if let Err(error) = restore_record(path, record) {
        if live_host && on_disk.is_none() {
            if let Err(save_error) = record.save(path) {
                return Err(format!("{error}; save restoration record: {save_error}"));
            }
        }
        return Err(error);
    }
    finish_restoration(path, signals)
}

fn log_restoration_diagnostic(path: &Path, error: &str) {
    let diagnostic = format!("{error}\n");
    if let Ok(mut log) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(sidecar(path, ".guardian.log"))
    {
        if log
            .metadata()
            .is_ok_and(|metadata| metadata.len() + diagnostic.len() as u64 <= 65_536)
        {
            let _ = log.write_all(diagnostic.as_bytes());
        }
    }
    let _ = std::io::stderr().write_all(diagnostic.as_bytes());
}

pub(crate) fn retire_guardian(guardian: &mut Child) -> Result<()> {
    match unsafe { WaitForSingleObject(guardian.as_raw_handle(), 250) } {
        WAIT_OBJECT_0 => return Ok(()),
        WAIT_TIMEOUT => {}
        _ => return Err(failure("wait for desktop guardian")),
    }
    if let Err(error) = guardian.kill() {
        if guardian.try_wait().map_err(|error| error.to_string())?.is_none() {
            return Err(format!("stop desktop guardian: {error}"));
        }
    }
    if unsafe { WaitForSingleObject(guardian.as_raw_handle(), 2_000) } != WAIT_OBJECT_0 {
        return Err("guardian exit timed out".into());
    }
    Ok(())
}

pub fn recover(path: &Path) -> Result<()> {
    if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) } == 0 {
        return Err(failure("SetProcessDpiAwarenessContext"));
    }
    let _host = MutexGuard::exclusive("Local\\SpiritAgentDesktopHost")?;
    let _lock = MutexGuard::restoration()?;
    let journal = read_journal(path)?;
    if let Some(journal) = &journal {
        let signals = SessionSignals::new(journal)?;
        signals.restoring.set()?;
        restore_record(path, journal)?;
        finish_restoration(path, &signals)?;
    }
    emit(json!({ "event": "recovered", "restored": journal.is_some() }));
    Ok(())
}

pub fn host(path: &Path) -> Result<()> {
    if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) } == 0 {
        return Err(failure("SetProcessDpiAwarenessContext"));
    }
    let _lock = MutexGuard::exclusive("Local\\SpiritAgentDesktopHost")?;
    let ready = Arc::new(Event::new(None, false)?);
    let receiver = commands(Arc::clone(&ready));
    let mut session: Option<Session> = None;
    let mut next_poll = Instant::now();
    let mut next_preview = next_poll;
    let mut starting = None::<(u32, Instant)>;
    emit(json!({ "event": "host_ready" }));
    loop {
        let mut message = MSG::default();
        for _ in 0..256 {
            if unsafe { PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) } == 0 {
                break;
            }
            unsafe {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }

        let now = Instant::now();
        if now >= next_poll {
            let mut interval = Duration::from_millis(200);
            if let Some(active) = session.as_mut() {
                let check_startup = || {
                    if let Some((_, deadline)) = starting {
                        require_deadline(deadline)?;
                    }
                    Ok(())
                };
                let result = check_startup().and_then(|()| active.poll()).and_then(|()| check_startup());
                if let Err(reason) = result {
                    let reason = interrupt_session(Some(active), "host_failure", reason);
                    if let Some((id, _)) = starting.take() {
                        reply(id, Err(reason.clone()));
                    }
                    return Err(reason);
                }
                if active.awaiting_commit() || !active.preparing() {
                    if let Some((id, _)) = starting.take() {
                        reply(id, Ok(serde_json::Value::Null));
                    }
                }
                if starting.is_some() {
                    interval = Duration::from_millis(20);
                }
            }
            next_poll = now + interval;
        }

        let mut wake_at = next_poll;
        if let Some(active) = session.as_mut() {
            if active.dock_preview_active() {
                if now >= next_preview {
                    active.poll_dock_preview();
                    next_preview = now + Duration::from_millis(20);
                }
                wake_at = wake_at.min(next_preview);
            }
        }

        match receiver.try_recv() {
            Ok(Ok(request)) => {
                let remaining = match request.remaining() {
                    Ok(remaining) => remaining,
                    Err(reason) => {
                        reply(request.id, Err(reason));
                        continue;
                    }
                };
                let stop = matches!(request.body, Command::Stop {});
                let prepare = matches!(request.body, Command::Prepare { .. });
                let startup = prepare || matches!(request.body, Command::Commit { .. });
                let deadline = Instant::now() + remaining;
                let result = execute_command(path, &mut session, request.body, request.id, deadline, &ready);
                if startup && result.is_ok() {
                    starting = Some((request.id, deadline));
                    next_poll = Instant::now();
                    if prepare {
                        emit(json!({ "event": "host_preparing" }));
                    }
                    continue;
                }
                let result = match result {
                    Ok(None) => continue,
                    Ok(Some(result)) => Ok(result),
                    Err(error) => Err(error),
                };
                let failed = result.as_ref().err().cloned();
                reply(request.id, result);
                if stop {
                    if let Some((id, _)) = starting {
                        reply(id, Err("桌面准备已取消。".into()));
                    }
                    return failed.map_or(Ok(()), Err);
                }
            }
            Ok(Err(reason)) => {
                return Err(interrupt_session(session.as_mut(), "command_channel_failure", reason));
            }
            Err(TryRecvError::Disconnected) => {
                return Err(interrupt_session(
                    session.as_mut(),
                    "command_channel_closed",
                    "desktop parent closed command channel".into(),
                ));
            }
            Err(TryRecvError::Empty) => {
                // 已排队的停止和取消请求先于异步读取结果处理。
                if let Some(active) = session.as_mut() {
                    active.poll_jump_list();
                }
                let handle = ready.raw();
                let wait = wake_at.saturating_duration_since(Instant::now());
                if unsafe {
                    MsgWaitForMultipleObjectsEx(1, &handle, wait.as_millis().max(1) as u32, QS_ALLINPUT, MWMO_INPUTAVAILABLE)
                } == WAIT_FAILED {
                    return Err(interrupt_session(session.as_mut(), "host_wait_failure", failure("wait for desktop events")));
                }
            }
        }
    }
}

fn reply(id: u32, result: Result<serde_json::Value>) {
    match result {
        Ok(result) => emit(json!({ "id": id, "ok": true, "result": result })),
        Err(reason) => emit(json!({ "id": id, "ok": false, "reason": reason })),
    }
}

pub fn guardian(path: &Path, session: &str) -> Result<()> {
    if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) } == 0 {
        return Err(failure("SetProcessDpiAwarenessContext"));
    }
    let journal = read_journal(path)?.ok_or("guardian journal is missing")?;
    if journal.session != session || actual_parent()? != journal.host_pid {
        return Err("guardian session ownership does not match".into());
    }
    let parent = process(journal.parent_pid)?;
    let host = process(journal.host_pid)?;
    if created(parent.0)? != journal.parent_created || created(host.0)? != journal.host_created {
        return Err("guardian process identity changed".into());
    }
    let signals = SessionSignals::new(&journal)?;
    // 紧急键由独立守护进程持有，宿主无响应时仍可请求恢复。
    if unsafe {
        RegisterHotKey(
            null_mut(),
            HOTKEY_ID,
            MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT,
            b'D' as u32,
        )
    } == 0
    {
        return Err("Ctrl+Alt+Shift+D is unavailable; desktop takeover was rejected".into());
    }
    struct Hotkey;
    impl Drop for Hotkey {
        fn drop(&mut self) {
            unsafe {
                UnregisterHotKey(null_mut(), HOTKEY_ID);
            }
        }
    }
    let _hotkey = Hotkey;
    if let Err(error) = crate::write_frame(br#"{"event":"guardian_ready"}"#) {
        log_restoration_diagnostic(path, &format!("guardian readiness pipe: {error}"));
    }
    let handles = [signals.finished.raw(), parent.0, host.0, signals.heartbeat.raw()];
    let mut last_change = Instant::now();
    let mut next_check = last_change;
    let reason = 'watch: loop {
        let wait = unsafe {
            MsgWaitForMultipleObjectsEx(handles.len() as u32, handles.as_ptr(), 200, QS_POSTMESSAGE, MWMO_INPUTAVAILABLE)
        };
        match wait {
            WAIT_OBJECT_0 => return Ok(()),
            1 => break "main_process_exit",
            2 => break "host_process_exit",
            3 => last_change = Instant::now(),
            WAIT_FAILED => {
                log_restoration_diagnostic(path, &failure("wait for desktop guardian events"));
                break "guardian_wait_failure";
            }
            _ => {}
        }
        let mut message = MSG::default();
        for _ in 0..64 {
            if unsafe { PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) } == 0 {
                break;
            }
            if message.message == WM_HOTKEY && message.wParam == HOTKEY_ID as usize {
                break 'watch "emergency_shortcut";
            }
        }
        let now = Instant::now();
        if now >= next_check {
            next_check = now + Duration::from_millis(200);
            if journal.windows.iter().any(|saved| !saved.identity.valid()) {
                break "desktop_window_lost";
            }
            if last_change.elapsed() > LEASE_DURATION {
                break "heartbeat_expired";
            }
        }
    };
    let retry_disk_until = Instant::now() + Duration::from_secs(5);
    loop {
        match restore_session(path, &journal, &signals, false, Some(reason)) {
            Ok(()) => return Ok(()),
            Err(error) => {
                log_restoration_diagnostic(path, &error);
                match read_journal(path) {
                    Ok(Some(saved)) if saved.same_session(&journal) => {}
                    Err(_) if Instant::now() < retry_disk_until => {}
                    _ => return Err(error),
                }
                thread::sleep(Duration::from_millis(500));
            }
        }
    }
}

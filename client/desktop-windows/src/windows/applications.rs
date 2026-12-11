use super::*;
use super::identity::{SHELL_POPUPS, class_units, has_class, shell_process_image};
use crate::emit_frame;
use super::workspace::WindowRelocation;
use std::collections::{HashMap, HashSet};
use windows::Win32::Foundation::{HWND as ComHwnd, PROPERTYKEY};
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToStringAlloc};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
    CoUninitialize,
};
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
use windows_sys::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows_sys::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;

#[path = "launches.rs"]
mod launches;
use launches::{LaunchRequest, Launches};
#[path = "activations.rs"]
mod activations;
use activations::{FocusAuthorization, PendingActivation};

const APP_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: windows::core::GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3),
    pid: 5,
};

pub(super) struct Apartment;
impl Apartment {
    pub(super) fn start() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|e| e.to_string())?;
        Ok(Self)
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RunningWindow {
    id: String,
    app_id: String,
    target: Option<String>,
    name: String,
    title: String,
    minimized: bool,
    on_desktop_display: bool,
    last_active: u64,
}

struct TrackedWindow {
    identity: Identity,
    value: RunningWindow,
    seen: bool,
}

fn packaged_id(owner: HANDLE) -> Option<String> {
    let mut size = 0;
    if unsafe { GetApplicationUserModelId(owner, &mut size, null_mut()) } != ERROR_INSUFFICIENT_BUFFER
        || !(1..=1024).contains(&size)
    {
        return None;
    }
    let mut buffer = vec![0u16; size as usize];
    if unsafe { GetApplicationUserModelId(owner, &mut size, buffer.as_mut_ptr()) } != ERROR_SUCCESS {
        return None;
    }
    Some(String::from_utf16_lossy(
        &buffer[..buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len())],
    ))
}

fn window_app_id(window: HWND) -> Option<String> {
    let store: IPropertyStore = unsafe { SHGetPropertyStoreForWindow(ComHwnd(window)) }.ok()?;
    let mut value = unsafe { store.GetValue(&APP_ID) }.ok()?;
    let text = unsafe { PropVariantToStringAlloc(&value) }
        .ok()
        .and_then(|text| {
            let result = unsafe { text.to_string() }.ok();
            unsafe {
                CoTaskMemFree(Some(text.0.cast()));
            }
            result
        });
    let _ = unsafe { PropVariantClear(&mut value) };
    text.filter(|id| id.len() <= 1024 && id.contains('!') && id.contains('_'))
}

unsafe extern "system" fn collect_child_pid(window: HWND, data: LPARAM) -> i32 {
    let pid = window_pid(window);
    let pids = unsafe { &mut *(data as *mut Vec<u32>) };
    if !pids.contains(&pid) {
        pids.push(pid);
    }
    1
}

fn application_target(identity: &Identity, app_id: Option<&str>, image: Option<&str>) -> Option<String> {
    let mut window_id = window_app_id(identity.window());
    if window_id.is_none() && app_id.is_none() && identity.class == "ApplicationFrameWindow" {
        let mut pids = Vec::<u32>::new();
        unsafe { EnumChildWindows(identity.window(), Some(collect_child_pid), &mut pids as *mut _ as LPARAM) };
        window_id = pids.into_iter().filter(|&pid| pid != identity.pid)
            .find_map(|pid| packaged_id(process(pid).ok()?.0));
    }
    if let Some(id) = window_id.as_deref().or(app_id) {
        return Some(format!("shell:AppsFolder\\{id}"));
    }
    image.filter(|path| identity.class != "ApplicationFrameWindow" && path.len() < 16_384)
        .map(str::to_owned)
}

fn title_units(window: HWND, buffer: &mut [u16; 513]) -> &[u16] {
    let size = unsafe { GetWindowTextW(window, buffer.as_mut_ptr(), buffer.len() as i32) };
    &buffer[..size.max(0) as usize]
}

fn window_candidate(window: HWND, parent_pid: u32) -> Option<u32> {
    if unsafe { IsWindowVisible(window) == 0 || GetAncestor(window, GA_ROOT) != window } {
        return None;
    }
    let pid = window_pid(window);
    let style = unsafe { GetWindowLongPtrW(window, GWL_STYLE) } as u32;
    let ex = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32;
    (pid != 0 && pid != parent_pid
        && style & WS_CHILD == 0 && ex & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) == 0
        && (unsafe { GetWindow(window, GW_OWNER) }.is_null() || ex & WS_EX_APPWINDOW != 0))
        .then_some(pid)
}

fn excluded_class(class: &[u16]) -> bool {
    has_class(class, &["Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd",
        "#32768", "tooltips_class32", "IME", "MSCTFIME UI"])
        || has_class(class, SHELL_POPUPS)
}

fn window_name(target: &str) -> String {
    Path::new(target).file_stem().unwrap_or_default().to_string_lossy().into_owned()
}

fn last_input() -> Option<u32> {
    let mut input = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    (unsafe { GetLastInputInfo(&mut input) } != 0).then_some(input.dwTime)
}

pub(super) fn activation_target(window: HWND) -> Result<Option<HWND>> {
    let root = unsafe { GetAncestor(window, GA_ROOTOWNER) };
    let popup = unsafe { GetLastActivePopup(root) };
    if !popup.is_null()
        && owned_by(popup, window)
        && unsafe { IsWindowVisible(popup) != 0 && IsWindowEnabled(popup) != 0 }
    {
        return Ok(Some(popup));
    }
    // 带隐藏 owner 的主窗口不能直接用 GetLastActivePopup 查弹窗；只在其所属分支内找可交互窗口。
    if unsafe { IsWindowEnabled(window) } == 0 {
        if let Some(popup) = top_windows()?.into_iter().find(|popup| {
            *popup != window
                && owned_by(*popup, window)
                && unsafe { IsWindowVisible(*popup) != 0 && IsWindowEnabled(*popup) != 0 }
        }) {
            return Ok(Some(popup));
        }
        return Ok(None);
    }
    Ok(Some(window))
}

#[derive(Serialize)]
struct ApplicationSnapshot<'a> {
    event: &'static str,
    revision: u64,
    status: &'static str,
    error: Option<&'a str>,
    windows: &'a [&'a RunningWindow],
}

struct SnapshotBytes(Vec<u8>);

impl Write for SnapshotBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > (2 * 1024 * 1024 - 1) - self.0.len() {
            return Err(io::Error::other("application snapshot exceeds 2 MiB"));
        }
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) struct Applications {
    desktop: IVirtualDesktopManager,
    // COM 接口须先释放，再退出 apartment。
    _apartment: Apartment,
    session: String,
    parent_pid: u32,
    windows: HashMap<usize, TrackedWindow>,
    next_window: u64,
    activity: u64,
    last_foreground: usize,
    last_scan: Instant,
    revision: u64,
    snapshot_error: Option<String>,
    scan_error: Option<String>,
    launches: Launches,
    activation: Option<PendingActivation>,
    next_activation: u64,
}

impl Applications {
    pub(super) fn new(session: &str, parent_pid: u32) -> Result<Self> {
        let apartment = Apartment::start()?;
        let desktop = unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_ALL) }
            .map_err(|e| e.to_string())?;
        Ok(Self {
            desktop,
            _apartment: apartment,
            session: session.into(),
            parent_pid,
            windows: HashMap::new(),
            next_window: 0,
            activity: 0,
            last_foreground: 0,
            last_scan: Instant::now() - Duration::from_secs(2),
            revision: 0,
            snapshot_error: None,
            scan_error: None,
            launches: Launches::default(),
            activation: None,
            next_activation: 0,
        })
    }

    fn on_virtual_desktop(&self, window: HWND, minimized: bool) -> Result<bool> {
        if !minimized {
            let mut cloaked = 0u32;
            let result = unsafe {
                DwmGetWindowAttribute(window, DWMWA_CLOAKED as u32,
                    (&mut cloaked as *mut u32).cast(), size_of::<u32>() as u32)
            };
            if result >= 0 && cloaked != 0 {
                return Ok(false);
            }
        }
        match unsafe { self.desktop.IsWindowOnCurrentVirtualDesktop(ComHwnd(window)) } {
            Ok(visible) => Ok(visible.as_bool()),
            // Explorer may not register a newly created or already destroyed window yet.
            Err(error) if unsafe { IsWindow(window) } == 0
                || matches!(error.code().0 as u32, 0x80070057 | 0x80070490) => Ok(false),
            Err(error) => Err(format!("查询窗口所在虚拟桌面失败: {error}")),
        }
    }

    fn eligible(&self, window: HWND) -> Result<bool> {
        if window_candidate(window, self.parent_pid).is_none()
            || excluded_class(class_units(window, &mut [0; 256])) || system_popup(window)
        {
            return Ok(false);
        }
        self.on_virtual_desktop(window, unsafe { IsIconic(window) } != 0)
    }

    fn scan(&mut self, workspace: &Workspace) -> Result<bool> {
        let _ = unsafe { self.desktop.IsWindowOnCurrentVirtualDesktop(ComHwnd(GetShellWindow())) }
            .map_err(|error| format!("查询虚拟桌面服务失败: {error}"))?;
        self.reconcile(workspace, &top_windows()?, true)
    }

    fn reconcile(&mut self, workspace: &Workspace, handles: &[HWND], full: bool) -> Result<bool> {
        let display = workspace.monitor()?;
        let initial = self.revision == 0;
        let count = handles.len();
        if initial {
            self.activity = count as u64;
        }
        let foreground = unsafe { GetAncestor(GetForegroundWindow(), GA_ROOT) } as usize;
        if foreground != self.last_foreground {
            self.last_foreground = foreground;
            self.activity += 1;
        }

        let mut candidates: Vec<_> = handles.iter().copied().enumerate().filter_map(|(index, window)| {
            Some((window_candidate(window, self.parent_pid)?, window, (count-index) as u64))
        }).collect();
        candidates.sort_unstable_by_key(|(pid, _, _)| *pid);

        let mut dirty = false;
        for group in candidates.chunk_by(|left, right| left.0 == right.0) {
            let pid = group[0].0;
            let Ok(owner) = process(pid) else { continue; };
            let Ok(birth) = created(owner.0) else { continue; };
            let image = process_image(owner.0).ok();
            if image.as_deref().is_some_and(shell_process_image) {
                continue;
            }
            let mut process_app_id = None;
            for &(_, window, order) in group {
                let mut class_buffer = [0; 256];
                let class = class_units(window, &mut class_buffer);
                if class.is_empty() || excluded_class(class) {
                    continue;
                }
                let minimized = unsafe { IsIconic(window) } != 0;
                if !self.on_virtual_desktop(window, minimized)? || window_pid(window) != pid {
                    continue;
                }

                let handle = window as usize;
                let mut title_buffer = [0; 513];
                let title = title_units(window, &mut title_buffer);
                let local = unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) } == display;
                let last_active = owned_by(foreground as HWND, window).then_some(self.activity);
                let existing = self.windows.get_mut(&handle).filter(|tracked| {
                    tracked.identity.pid == pid && tracked.identity.created == birth
                        && tracked.identity.matches_class(class)
                });

                if let Some(tracked) = existing {
                    tracked.seen = true;
                    let value = &mut tracked.value;
                    if value.target.is_none() {
                        let app_id = process_app_id.get_or_insert_with(|| packaged_id(owner.0));
                        if let Some(target) = application_target(&tracked.identity, app_id.as_deref(), image.as_deref()) {
                            value.name = window_name(&target);
                            value.app_id = normalize_target(&target);
                            value.target = Some(target);
                            dirty = true;
                        }
                    }
                    let decoded = || char::decode_utf16(title.iter().copied()).map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER));
                    if !value.title.chars().eq(decoded()) {
                        value.title.clear();
                        value.title.extend(decoded());
                        dirty = true;
                    }
                    let last_active = last_active.unwrap_or(value.last_active);
                    dirty |= (value.minimized, value.on_desktop_display, value.last_active)
                        != (minimized, local, last_active);
                    (value.minimized, value.on_desktop_display, value.last_active) = (minimized, local, last_active);
                    continue;
                }

                let identity = Identity {
                    handle: handle as u64, pid, created: birth,
                    class: String::from_utf16_lossy(class), visible: true,
                };
                let app_id = process_app_id.get_or_insert_with(|| packaged_id(owner.0));
                let target = application_target(&identity, app_id.as_deref(), image.as_deref());
                let title = String::from_utf16_lossy(title);
                self.next_window += 1;
                self.windows.insert(handle, TrackedWindow {
                    identity, seen: true,
                    value: RunningWindow {
                        id: format!("{}:{}", self.session, self.next_window),
                        app_id: target.as_deref().map(normalize_target)
                            .unwrap_or_else(|| format!("window:{}:{}", self.session, self.next_window)),
                        name: target.as_deref().map_or_else(|| title.clone(), window_name),
                        target, title, minimized, on_desktop_display: local,
                        last_active: last_active.unwrap_or(if initial { order } else { 0 }),
                    },
                });
                dirty = true;
            }
        }
        let before = self.windows.len();
        if full {
            self.windows.retain(|_, tracked| std::mem::take(&mut tracked.seen));
        } else {
            for window in handles {
                let handle = *window as usize;
                if self.windows.get_mut(&handle).is_some_and(|tracked| !std::mem::take(&mut tracked.seen)) {
                    self.windows.remove(&handle);
                }
            }
        }
        Ok(dirty || before != self.windows.len())
    }

    pub(super) fn poll(&mut self, events: &[(u32, usize)], force: bool, workspace: &Workspace) -> Result<()> {
        let interval = if self.launches.pending() || self.activation.is_some() {
            Duration::from_millis(100)
        } else {
            Duration::from_secs(2)
        };
        let mut full = force || self.scan_error.is_some() || self.last_scan.elapsed() >= interval;
        let mut affected = Vec::new();
        let mut dirty = false;
        for &(event, handle) in events {
            match event {
                0 => {
                    self.cancel_operations();
                    dirty |= !self.windows.is_empty();
                    self.windows.clear();
                    full = true;
                }
                EVENT_SYSTEM_FOREGROUND | EVENT_OBJECT_CLOAKED | EVENT_OBJECT_UNCLOAKED => full = true,
                EVENT_OBJECT_DESTROY | EVENT_OBJECT_CREATE => {
                    if self.activation.as_ref().is_some_and(|pending| pending.involves(handle)) {
                        self.activation = None;
                        emit(json!({ "event": "warning", "reason": "程序窗口已重新创建，请重新选择。" }));
                    }
                    dirty |= self.windows.remove(&handle).is_some();
                    affected.push(handle as HWND);
                }
                EVENT_SYSTEM_MOVESIZESTART => {}
                _ => affected.push(handle as HWND),
            }
        }
        if !full && affected.is_empty() {
            return Ok(());
        }
        let scan = if full {
            self.last_scan = Instant::now();
            self.scan(workspace)
        } else {
            affected.sort_unstable();
            affected.dedup();
            self.reconcile(workspace, &affected, false)
        };
        let error = match scan {
            Ok(changed) => {
                dirty |= changed;
                None
            }
            Err(error) => {
                self.windows.clear();
                if let Ok(desktop) = unsafe { CoCreateInstance(&VirtualDesktopManager, None, CLSCTX_ALL) } {
                    self.desktop = desktop;
                }
                Some(error)
            }
        };
        if let Some(mut activation) = self.activation.take() {
            let window = activation.root().window();
            match self.eligible(window).and_then(|eligible| {
                if !eligible {
                    return Err("窗口已关闭或已离开当前桌面。".into());
                }
                activation.poll(workspace)
            }) {
                Ok(false) => self.activation = Some(activation),
                Ok(true) => {}
                Err(reason) => emit(json!({ "event": "warning", "reason": reason })),
            }
        }
        self.launches.poll(&self.windows, workspace);
        if self.revision == 0 || dirty || error != self.scan_error {
            self.scan_error = error;
            self.publish();
        }
        if force {
            if let Some(error) = &self.snapshot_error {
                return Err(error.clone());
            }
        }
        Ok(())
    }

    fn publish(&mut self) {
        self.revision += 1;
        let mut windows: Vec<_> = self.windows.values().map(|tracked| &tracked.value).collect();
        windows.sort_unstable_by(|a, b| a.id.cmp(&b.id));
        let snapshot = ApplicationSnapshot {
            event: "applications", revision: self.revision,
            status: if self.scan_error.is_some() { "unavailable" } else { "ready" },
            error: self.scan_error.as_deref(),
            windows: &windows,
        };
        let mut output = SnapshotBytes(Vec::new());
        match serde_json::to_writer(&mut output, &snapshot) {
            Ok(()) => {
                self.snapshot_error.clone_from(&self.scan_error);
                emit_frame(&output.0);
            }
            Err(_) => {
                let reason = "运行窗口列表超过传输上限。";
                self.snapshot_error = Some(reason.into());
                emit(json!({ "event": "applications", "revision": self.revision, "status": "unavailable",
                    "error": reason, "windows": [] }));
            }
        }
    }

    pub(super) fn close_windows(&self, ids: &[String], workspace: &Workspace, deadline: Instant) -> Result<()> {
        if ids.is_empty() || ids.iter().collect::<HashSet<_>>().len() != ids.len() {
            return Err("无效窗口列表。".into());
        }
        let mut targets = Vec::with_capacity(ids.len());
        for id in ids {
            let tracked = self
                .windows
                .values()
                .find(|tracked| tracked.value.id == *id)
                .ok_or("窗口已关闭或桌面已改变，请重新选择。")?;
            let window = tracked.identity.window();
            if !tracked.identity.valid() || !self.eligible(window)? || !workspace.on_display(window) {
                return Err("窗口已关闭或已离开当前桌面。".into());
            }
            if unsafe { IsWindowEnabled(window) } == 0 {
                return Err("该窗口正在等待对话框，请先处理对话框。".into());
            }
            targets.push(&tracked.identity);
        }
        for (sent, identity) in targets.into_iter().enumerate() {
            let requested = (|| {
                let window = identity.window();
                if !identity.valid() || !self.eligible(window)? || !workspace.on_display(window)
                    || unsafe { IsWindowEnabled(window) } == 0
                {
                    return Err("窗口已改变，请重新选择。".into());
                }
                if Instant::now() >= deadline {
                    return Err("关闭窗口的请求已过期。".into());
                }
                if unsafe { PostMessageW(window, WM_CLOSE, 0, 0) } == 0 {
                    return Err(failure("请求关闭窗口失败"));
                }
                Ok(())
            })();
            if let Err(error) = requested {
                return Err(if sent == 0 { error } else { format!("已向 {sent} 个窗口发送关闭请求，其余请求未发送。{error}") });
            }
        }
        Ok(())
    }

    pub(super) fn preview_sources(&self, ids: &[String], workspace: &Workspace) -> Vec<dock_preview::PreviewSource> {
        let by_id: HashMap<_, _> = self.windows.values()
            .map(|tracked| (tracked.value.id.as_str(), tracked))
            .collect();
        ids.iter().filter_map(|id| {
            let tracked = by_id.get(id.as_str())?;
            let window = tracked.identity.window();
            if !tracked.identity.valid() || !workspace.on_display(window) || !self.eligible(window).ok()? {
                return None;
            }
            Some(dock_preview::PreviewSource {
                id: id.clone(),
                title: if tracked.value.title.is_empty() { &tracked.value.name } else { &tracked.value.title }.clone(),
                identity: tracked.identity.clone(),
            })
        }).collect()
    }

    pub(super) fn activate(&mut self, id: &str, allow_remote: bool, workspace: &Workspace, deadline: Instant) -> Result<String> {
        let tracked = self
            .windows
            .values()
            .find(|tracked| tracked.value.id == id)
            .ok_or("窗口已关闭或桌面已改变，请重新选择。")?;
        let window = tracked.identity.window();
        if !tracked.identity.valid() || !self.eligible(window)? {
            return Err("窗口已关闭或已离开当前桌面。".into());
        }
        if !allow_remote && !workspace.on_display(window) {
            return Err("窗口已移到其他屏幕，请重新选择程序。".into());
        }
        require_deadline(deadline)?;
        let identity = tracked.identity.clone();
        self.activation = None;
        self.next_activation += 1;
        let activation_id = format!("{}:activation:{}", self.session, self.next_activation);
        self.activation = Some(PendingActivation::start(identity, activation_id.clone(), id.into(), self.parent_pid, !allow_remote, workspace));
        Ok(activation_id)
    }

    pub(super) fn authorize_focus(&mut self, activation_id: &str, granted: bool, workspace: &Workspace, deadline: Instant) -> Result<FocusAuthorization> {
        let Some(pending) = self.activation.as_ref() else { return Ok(FocusAuthorization::Stale); };
        if !self.eligible(pending.root().window())? {
            self.activation = None;
            return Err("窗口已离开当前虚拟桌面。".into());
        }
        let result = self.activation.as_mut().ok_or("窗口激活已结束。")?.authorize(activation_id, granted, workspace, deadline);
        if result.is_err() || matches!(result, Ok(FocusAuthorization::Completed)) {
            self.activation = None;
        }
        result
    }

    pub(super) fn require_local_launch_source(
        &self,
        ids: &[String],
        workspace: &Workspace,
    ) -> Result<()> {
        if self.revision == 0 {
            return Err("运行程序列表暂时不可用，请重试。".into());
        }
        if let Some(error) = &self.snapshot_error {
            return Err(error.clone());
        }

        let ids: HashSet<_> = ids.iter().map(String::as_str).collect();
        let mut query_error = None;
        for tracked in self
            .windows
            .values()
            .filter(|window| ids.contains(window.value.id.as_str()))
        {
            let window = tracked.identity.window();
            if !tracked.identity.valid() || !workspace.on_display(window) {
                continue;
            }
            match self.eligible(window) {
                Ok(true) => return Ok(()),
                Ok(false) => (),
                Err(error) => query_error = Some(error),
            }
        }
        Err(query_error.unwrap_or_else(|| "程序窗口已关闭或移屏，请重新选择。".into()))
    }

    pub(super) fn launch_external(
        &mut self,
        target: &str,
        app_id: &str,
        workspace: &Workspace,
        deadline: Instant,
    ) -> Result<()> {
        let request = LaunchRequest::external(target, app_id)?;
        self.launches.start(request, self.parent_pid, workspace, deadline)
    }

    pub(super) fn cancel_operations(&mut self) {
        self.activation = None;
        self.launches.cancel();
    }

    pub(super) fn cancel_interaction(&mut self) {
        self.activation = None;
        self.launches.cancel_placement();
    }

    pub(super) fn launch_jump_list(
        &mut self,
        task: &jump_lists::JumpListTask,
        target: &str,
        workspace: &Workspace,
        deadline: Instant,
    ) -> Result<()> {
        let request = LaunchRequest::jump_list(task, target)?;
        self.launches.start(request, self.parent_pid, workspace, deadline)
    }
}

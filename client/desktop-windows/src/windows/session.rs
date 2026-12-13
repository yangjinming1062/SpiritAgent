use super::dock_preview::DockPreview;
use super::*;

pub(crate) struct Session {
    pub(crate) journal: Journal,
    layers: Option<DesktopLayers>,
    pub(crate) guardian: Child,
    pub(crate) path: PathBuf,
    pub(crate) last_heartbeat: Instant,
    pub(crate) foreground: Option<(bool, bool, bool)>,
    pub(crate) overlay_geometry_pending: Option<Instant>,
    pub(crate) child_order_pending: Option<Instant>,
    pub(crate) last_work_area: Option<Bounds>,
    pub(crate) workspace: Workspace,
    pub(crate) events: WinEvents,
    pub(crate) applications: Applications,
    pub(crate) takeover: bool,
    pub(crate) last_shell_scan: Instant,
    pub(crate) stopped: bool,
    pub(crate) signals: SessionSignals,
    pub(crate) tray: Tray,
    pub(crate) last_tray: Option<tray::SystemTray>,
    pub(crate) tray_style: Option<TrayStyle>,
    pub(crate) palette: Palette,
    startup: Option<Startup>,
    dock_preview: Option<DockPreview>,
    dock_selection: Option<DockSelection>,
    jump_list: Option<jump_lists::PendingRead>,
}

struct Startup {
    phase: StartupPhase,
    deadline: Instant,
    requires_taskbar: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StartupPhase {
    Discovering,
    AwaitingCommit,
    Committing,
}

struct DockSelection {
    request_id: u64,
    window_id: String,
    overlay: Identity,
    foreground: HWND,
    expires: Instant,
    sent: bool,
}

fn parse_hwnd(handle: &str) -> Result<HWND> {
    if handle.len() > 16 || !handle.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("invalid desktop window handle".into());
    }
    match usize::from_str_radix(handle, 16) {
        Ok(value) if value != 0 => Ok(value as HWND),
        _ => Err("invalid desktop window handle".into()),
    }
}

fn external_input_released() -> bool {
    [
        VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1,
        VK_XBUTTON2,
    ]
    .into_iter()
    .all(|key| unsafe { GetAsyncKeyState(i32::from(key)) >= 0 })
}

pub(crate) struct InputAttachment {
    pub(crate) source: u32,
    pub(crate) target: u32,
}

impl Drop for InputAttachment {
    fn drop(&mut self) {
        if unsafe { AttachThreadInput(self.source, self.target, 0) } == 0 {
            emit(json!({ "event": "failure", "reason": failure("detach desktop input thread") }));
            // 线程附着不能遗留在循环内；退出自有 host，让独立 guardian 恢复。
            std::process::exit(1);
        }
    }
}

fn wait_for_guardian(guardian: &mut Child) -> Result<()> {
    let output = guardian.stdout.take().ok_or("guardian stdout unavailable")?;
    let (sender, receiver) = channel();
    thread::spawn(move || {
        let mut line = String::new();
        let result = BufReader::new(output).take(65_537).read_line(&mut line)
            .map_err(|error| format!("read desktop guardian readiness: {error}"))
            .and_then(|size| {
                if size == 0 || size > 65_536 {
                    return Err("invalid desktop guardian readiness length".into());
                }
                serde_json::from_str::<serde_json::Value>(&line).map_err(|error| error.to_string())
            });
        let _ = sender.send(result);
    });
    let ready = receiver.recv_timeout(Duration::from_secs(5))
        .map_err(|error| format!("desktop guardian readiness: {error}"))??;
    if ready.get("event").and_then(serde_json::Value::as_str) == Some("guardian_ready") {
        return Ok(());
    }
    Err(ready.get("reason").and_then(serde_json::Value::as_str)
        .unwrap_or("invalid desktop guardian readiness event").to_owned())
}

impl Session {
    pub(crate) fn prepare(
        path: &Path,
        parent_pid: u32,
        takeover: bool,
        palette: Palette,
        specs: &[WindowSpec],
        work_area: Bounds,
        deadline: Instant,
    ) -> Result<Self> {
        if actual_parent()? != parent_pid {
            return Err("desktop windows must belong to the helper's real parent process".into());
        }
        let [first, second] = specs else { return Err("desktop requires one background and one overlay".into()); };
        let (background, overlay) = match (first.role, second.role) {
            (WindowRole::Background, WindowRole::Overlay) => (first, second),
            (WindowRole::Overlay, WindowRole::Background) => (second, first),
            _ => return Err("desktop requires one background and one overlay".into()),
        };
        if background.bounds != overlay.bounds {
            return Err("desktop windows must share the interaction display".into());
        }
        let mut workspace = Workspace::prepare(work_area, overlay.bounds, parent_pid, takeover)?;
        let target = workspace.display_bounds();
        if read_journal(path)?.is_some() {
            return Err("an unrecovered desktop journal exists".into());
        }
        let parent_created = created(process(parent_pid)?.0)?;
        let host_pid = unsafe { GetCurrentProcessId() };
        let host_created = created(unsafe { GetCurrentProcess() })?;
        let capture = |spec: &WindowSpec| -> Result<RestoreWindow> {
            let window = parse_hwnd(&spec.handle)?;
            let identity = Identity::capture(window)?;
            if identity.pid != parent_pid || identity.created != parent_created {
                return Err("desktop window does not belong to Electron main".into());
            }
            if !unsafe { GetParent(window) }.is_null() {
                return Err("desktop attachment requires an independent top-level window".into());
            }
            let non_rude = (spec.role == WindowRole::Overlay).then(|| {
                (unsafe { GetPropW(window, wide(NON_RUDE_PROPERTY).as_ptr()) }) as usize as u64
            });
            Ok(RestoreWindow {
                identity, parent: 0,
                style: unsafe { GetWindowLongPtrW(window, GWL_STYLE) } as i64,
                ex_style: unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as i64,
                bounds: rectangle(window)?,
                role: spec.role, non_rude,
            })
        };
        let windows = [capture(background)?, capture(overlay)?];
        let events = WinEvents::start()?;
        worker()?;
        let mut journal = Journal {
            phase: JournalPhase::Prepared,
            session: format!(
                "{host_pid}-{}",
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|error| error.to_string())?
                    .as_nanos()
            ),
            parent_pid,
            parent_created,
            host_pid,
            host_created,
            shell: Vec::new(),
            windows,
            appbar: workspace.appbar_restore(),
            desktop_bounds: target,
            regions: Vec::new(),
            tray_style: None,
            tray_placements: Vec::new(),
        };
        if takeover {
            for identity in shell_windows(target)? {
                journal.capture_shell(identity)?;
            }
        }
        let tray = Tray::new();
        let mut tray_style = TrayStyle::prepare(&journal, palette)?;
        let requires_taskbar = takeover && (tray_style.is_some() || workspace.is_primary()?);
        journal.tray_style = tray_style.as_ref().map(TrayStyle::record);
        let signals = SessionSignals::new(&journal)?;
        workspace.bind_restoration(Arc::clone(&signals.restoring));
        let executable = std::env::current_exe().map_err(|error| error.to_string())?;
        if let Some(directory) = path.parent() {
            fs::create_dir_all(directory)
                .map_err(|error| format!("create desktop journal directory: {error}"))?;
        }
        require_deadline(deadline)?;
        journal.save(path)?;
        let mut guardian = ProcessCommand::new(executable)
            .args(["guardian", "--journal"])
            .arg(path)
            .args(["--session", &journal.session])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|error| {
                let reason = format!("start desktop guardian: {error}");
                match restore_session(path, &journal, &signals, true, None) {
                    Ok(()) => reason,
                    Err(rollback) => format!("{reason}; restoration: {rollback}"),
                }
            })?;
        let prepared = (|| {
            wait_for_guardian(&mut guardian)?;
            let _lock = MutexGuard::restoration()?;
            signals.check()?;
            workspace.monitor()?;
            require_deadline(deadline)?;
            journal.phase = JournalPhase::Styling;
            journal.save(path)?;
            require_deadline(deadline)?;
            if let Some(style) = &mut tray_style {
                style.begin(false)?;
            }
            Applications::new(&journal.session, parent_pid)
        })();
        let applications = match prepared {
            Ok(applications) => applications,
            Err(mut reason) => {
                match restore_session(path, &journal, &signals, true, None) {
                    Ok(()) => {
                        if let Err(error) = retire_guardian(&mut guardian) {
                            reason = format!("{reason}; guardian cleanup: {error}");
                        }
                    }
                    Err(error) => reason = format!("{reason}; restoration: {error}"),
                }
                return Err(reason);
            }
        };
        let startup = Startup {
            phase: StartupPhase::Discovering,
            deadline: tray_style::discovery_deadline(),
            requires_taskbar,
        };
        let last_tray = tray.state;
        Ok(Self {
            journal,
            layers: None,
            guardian,
            path: path.into(),
            last_heartbeat: Instant::now(),
            foreground: None,
            overlay_geometry_pending: None,
            child_order_pending: None,
            last_work_area: None,
            workspace,
            events,
            applications,
            takeover,
            last_shell_scan: Instant::now(),
            stopped: false,
            signals,
            tray,
            last_tray,
            tray_style,
            palette,
            startup: Some(startup),
            dock_preview: None,
            dock_selection: None,
            jump_list: None,
        })
    }

    pub(crate) fn preparing(&self) -> bool {
        self.startup.is_some()
    }

    pub(crate) fn awaiting_commit(&self) -> bool {
        self.startup
            .as_ref()
            .is_some_and(|start| start.phase == StartupPhase::AwaitingCommit)
    }

    pub(crate) fn request_commit(&mut self, palette: Palette, deadline: Instant) -> Result<()> {
        if !self.awaiting_commit() {
            return Err("桌面宿主尚未完成准备。".into());
        }
        let _lock = self.transaction()?;
        require_deadline(deadline)?;
        self.refresh_shell()?;
        require_deadline(deadline)?;
        self.palette = palette;
        if let Some(style) = &self.tray_style {
            style.set_palette(palette);
        }
        let start = self.startup.as_mut().ok_or("desktop is already active")?;
        start.deadline = tray_style::discovery_deadline().min(deadline);
        start.phase = StartupPhase::Committing;
        Ok(())
    }

    fn poll_startup(&mut self) -> Result<()> {
        let startup = self.startup.as_ref().ok_or("desktop is already active")?;
        let phase = startup.phase;
        let deadline = startup.deadline;
        let waiting_for_taskbar = startup.requires_taskbar && self.tray_style.is_none();
        if phase == StartupPhase::AwaitingCommit {
            if let Some(style) = &self.tray_style {
                style.renew();
            }
            return Ok(());
        }
        let rebinding = self
            .tray_style
            .as_ref()
            .is_some_and(|style| !style.matches_target(&self.journal.shell));
        if (waiting_for_taskbar || rebinding) && Instant::now() >= deadline {
            return Err("等待交互屏任务栏重建超时。".into());
        }
        if self.takeover
            && (rebinding || self.last_shell_scan.elapsed() >= Duration::from_millis(250))
        {
            let _lock = self.transaction()?;
            self.refresh_shell()?;
            return Ok(());
        }
        if waiting_for_taskbar {
            return Ok(());
        }
        if let Some(style) = &mut self.tray_style {
            if !style.poll_ready(phase == StartupPhase::Committing, Some(deadline))? {
                return Ok(());
            }
        }
        if phase == StartupPhase::Committing
            && self.takeover
            && !self.tray.poll_geometry(&self.journal)?
        {
            if Instant::now() >= deadline {
                return Err("等待系统托盘按钮位置稳定超时。".into());
            }
            return Ok(());
        }
        let _lock = self.transaction()?;
        self.require_display()?;
        if self.takeover {
            let shell = shell_windows(self.journal.desktop_bounds)?;
            if shell.len() != self.journal.shell.len()
                || shell.iter().any(|item| {
                    !self
                        .journal
                        .shell
                        .iter()
                        .any(|saved| saved.same_window(item))
                })
            {
                if Instant::now() >= deadline {
                    return Err("等待交互屏任务栏稳定超时。".into());
                }
                self.refresh_shell()?;
                return Ok(());
            }
            // Record the geometry and visibility at handoff, after any user changes during discovery.
            if phase == StartupPhase::Committing {
                self.journal.shell.clear();
                self.journal.tray_placements.clear();
                self.journal.regions.clear();
                for item in shell {
                    self.journal.capture_shell(item)?;
                }
            }
        }
        if let Some(startup) = self
            .startup
            .as_mut()
            .filter(|start| start.phase == StartupPhase::Discovering)
        {
            startup.phase = StartupPhase::AwaitingCommit;
            return Ok(());
        }
        if self
            .tray_style
            .as_ref()
            .is_some_and(|style| !style.placement_ready())
        {
            if Instant::now() >= deadline {
                return Err("等待系统托盘样式及位置同步超时。".into());
            }
            return Ok(());
        }
        self.commit_layers()
    }

    fn commit_layers(&mut self) -> Result<()> {
        self.journal.phase = JournalPhase::Attaching;
        self.journal.save(&self.path)?;
        let layers = DesktopLayers::discover(self.takeover)?;
        if !layers.icons.visible || !layers.background_parent().visible {
            return Err("Explorer desktop layer is not visible".into());
        }
        attach_background(self.journal.background(), &layers, self.journal.desktop_bounds)?;
        attach_overlay(self.journal.overlay(), self.journal.desktop_bounds)?;
        if self.takeover {
            self.tray.refresh(&self.journal)?;
            self.tray.apply(&self.journal, self.tray_style.as_ref())?;
            self.workspace.activate()?;
        }
        layers.order(self.journal.background())?;
        if self
            .tray_style
            .as_ref()
            .is_some_and(|style| !style.placement_ready())
        {
            return Err("接管期间系统托盘状态已变化。".into());
        }
        self.layers = Some(layers);
        self.startup = None;
        self.publish_work_area();
        emit(json!({ "event": "system_tray", "tray": self.tray.state }));
        self.last_tray = self.tray.state;
        Ok(())
    }

    pub(crate) fn set_palette(&mut self, palette: Palette, deadline: Instant) -> Result<()> {
        let _transaction = self.transaction()?;
        require_deadline(deadline)?;
        self.palette = palette;
        if let Some(style) = &mut self.tray_style {
            style.heartbeat(palette)?;
        }
        Ok(())
    }

    pub(crate) fn set_tray_layout(&mut self, layout: Option<TrayLayout>, deadline: Instant) -> Result<()> {
        let _transaction = self.transaction()?;
        if !self.takeover {
            return if layout.is_none() { Ok(()) } else { Err("native system tray is not enabled".into()) };
        }
        require_deadline(deadline)?;
        self.tray.set_layout(layout, self.journal.desktop_bounds)?;
        self.tray.apply(&self.journal, self.tray_style.as_ref())?;
        self.publish_tray();
        Ok(())
    }

    pub(crate) fn set_dock_preview(&mut self, layout: Option<DockPreviewLayout>, deadline: Instant) -> Result<()> {
        let mut previous = self.dock_preview.take();
        self.dock_selection = None;
        let Some(layout) = layout else { return Ok(()); };
        self.signals.check()?;
        let now = Instant::now();
        let Ok(remaining) = crate::until(layout.expires_at) else { return Ok(()); };
        let hover_until = now + remaining;
        if !self.takeover || self.workspace.fullscreen(foreground_window()) {
            return Ok(());
        }
        let overlay = &self.journal.overlay().identity;
        if !overlay.valid() {
            return Err("桌面交互层已改变，无法显示窗口预览。".into());
        }
        let dpi = unsafe { GetDpiForWindow(overlay.window()) };
        if dpi == 0 || unsafe { IsWindowVisible(overlay.window()) == 0 || IsIconic(overlay.window()) != 0 } {
            return Ok(());
        }
        let screen = self.journal.desktop_bounds;
        let work = self.workspace.current();
        let anchor = layout.anchor;
        if !anchor.valid()
            || layout.request_id == 0
            || anchor.x < screen.x
            || anchor.x + anchor.width > screen.x + screen.width
            || anchor.y < work.y + work.height - 2
            || anchor.y + anchor.height > screen.y + screen.height
        {
            return Err("Dock preview anchor is outside the current display rail".into());
        }
        require_deadline(deadline)?;
        if Instant::now() >= hover_until {
            return Ok(());
        }
        if previous.as_mut().is_some_and(|preview| preview.renew(&layout, work)) {
            self.dock_preview = previous;
            return Ok(());
        }
        drop(previous);

        let sources = self.applications.preview_sources(&layout.window_ids, &self.workspace);
        require_deadline(deadline)?;
        if Instant::now() < hover_until {
            self.signals.check()?;
            self.dock_preview = DockPreview::show(layout, work, dpi, self.palette, sources)?;
        }
        Ok(())
    }

    pub(crate) fn clear_dock_preview(&mut self) {
        self.dock_preview = None;
        self.dock_selection = None;
    }

    pub(crate) fn dock_preview_active(&self) -> bool {
        self.dock_preview.is_some() || self.dock_selection.is_some()
    }

    pub(crate) fn poll_dock_preview(&mut self) {
        if let Some(preview) = &mut self.dock_preview {
            if preview.should_close() {
                self.dock_preview = None;
            } else if let Some(window_id) = preview.selection() {
                let request_id = preview.request_id;
                let foreground = preview.foreground;
                self.dock_preview = None;
                self.select_dock_preview(request_id, window_id, foreground);
            }
        }

        let Some(selection) = &mut self.dock_selection else { return; };
        let foreground = foreground_window();
        if Instant::now() >= selection.expires || !selection.overlay.valid() || !external_input_released() {
            self.dock_selection = None;
        } else if foreground == selection.overlay.window() {
            if !selection.sent {
                selection.sent = true;
                emit(json!({ "event": "dock_preview_selected", "request_id": selection.request_id, "window_id": selection.window_id }));
            }
        } else if selection.sent || (!foreground.is_null() && foreground != selection.foreground) {
            self.dock_selection = None;
        }
    }

    fn select_dock_preview(&mut self, request_id: u64, window_id: String, foreground: HWND) {
        let expires = Instant::now() + Duration::from_millis(1600);
        if !self.takeover || foreground.is_null() || !external_input_released() {
            return;
        }
        let Some(source) = self.applications
            .preview_sources(std::slice::from_ref(&window_id), &self.workspace)
            .pop() else {
            return;
        };
        let source_window = source.identity.window();
        let target_already_foreground = owned_by(foreground, source_window)
            && applications::activation_target(source_window)
                .is_ok_and(|target| target.is_some_and(|target| owned_by(foreground, target)));
        let Ok(_transaction) = MutexGuard::restoration() else { return; };
        if self.signals.check().is_err() {
            return;
        }
        let overlay = self.journal.overlay().identity.clone();
        if !overlay.valid() {
            return;
        }
        let window = overlay.window();
        if !source.identity.valid()
            || !self.workspace.on_display(source_window)
            || self.workspace.fullscreen(foreground)
            || unsafe { IsWindowVisible(window) == 0 || IsIconic(window) != 0 }
            || Instant::now() >= expires
            || !external_input_released()
            || foreground_window() != foreground
        {
            return;
        }
        self.cancel_interaction();
        if target_already_foreground {
            return;
        }
        // 完成点击且前台保持不变，才将前台交给已登记的桌面界面。
        if foreground != window && unsafe { SetForegroundWindow(window) } == 0 {
            emit(json!({ "event": "warning", "reason": "无法激活预览窗口，请重新选择。" }));
            return;
        }
        self.dock_selection = Some(DockSelection {
            request_id,
            window_id,
            overlay,
            foreground,
            expires,
            sent: false,
        });
    }

    fn publish_work_area(&mut self) {
        let area = self.workspace.current();
        if self.last_work_area != Some(area) {
            emit(json!({ "event": "work_area", "work_area": area }));
            self.last_work_area = Some(area);
        }
    }

    pub(crate) fn publish_tray(&mut self) {
        if self.last_tray != self.tray.state {
            emit(json!({ "event": "system_tray", "tray": self.tray.state }));
            self.last_tray = self.tray.state;
        }
    }

    pub(crate) fn heartbeat(&mut self) -> Result<()> {
        self.signals.check()?;
        self.signals.heartbeat.set()?;
        self.last_heartbeat = Instant::now();
        Ok(())
    }

    pub(super) fn transaction(&self) -> Result<MutexGuard> {
        let lock = MutexGuard::restoration()?;
        self.signals.check()?;
        Ok(lock)
    }

    pub(crate) fn refresh_applications(&mut self, force: bool) -> Result<()> {
        let events = self.events.drain();
        let shell_changed = self.takeover && events.iter().any(|(event, handle)| {
            *event == 0
                || self.journal.shell.iter().any(|identity| identity.handle == *handle as u64)
                || ["TrayNotifyWnd", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"]
                    .contains(&class_name(*handle as HWND).as_str())
        });
        {
            let _transaction = self.transaction()?;
            self.require_display()?;
            let reattach = !self.layers.as_ref().is_some_and(DesktopLayers::valid);
            if reattach {
                let replacement = DesktopLayers::discover(self.takeover)?;
                attach_background(self.journal.background(), &replacement, self.journal.desktop_bounds)?;
                self.layers = Some(replacement);
            }
            if shell_changed || reattach {
                self.refresh_shell()?;
            }
            let layers = self.layers.as_ref().ok_or("desktop layers are not mounted")?;
            let changed = layers.order(self.journal.background())?;
            let verification = layers.verify(self.journal.background(), self.journal.desktop_bounds);
            if changed || verification.is_err() {
                if self
                    .child_order_pending
                    .get_or_insert_with(Instant::now)
                    .elapsed()
                    >= DESKTOP_LAYER_TIMEOUT
                {
                    return Err(verification.err().unwrap_or_else(|| {
                        "desktop child window ordering did not settle".into()
                    }));
                }
            } else {
                self.child_order_pending = None;
            }
            self.workspace.poll(&events)?;
            self.publish_work_area();
        }
        self.applications.poll(&events, force, &self.workspace)?;
        if let Some(preview) = &self.dock_preview {
            let sources = self.applications.preview_sources(&preview.window_ids, &self.workspace);
            if preview.work != self.workspace.current() || !preview.update(sources, self.palette) {
                self.dock_preview = None;
            }
        }
        Ok(())
    }

    pub(crate) fn require_display(&self) -> Result<()> {
        self.workspace.monitor().map(|_| ())
    }

    pub(crate) fn activate_external(&mut self, window_id: &str, allow_remote: bool, preview_id: Option<u64>, deadline: Instant) -> Result<String> {
        self.refresh_applications(false)?;
        let _transaction = self.transaction()?;
        require_deadline(deadline)?;
        let selection = self.dock_selection.take();
        self.require_external_interaction()?;
        if let Some(preview_id) = preview_id {
            if allow_remote || !selection.is_some_and(|selection| {
                selection.sent && selection.request_id == preview_id && selection.window_id == window_id
                    && Instant::now() < selection.expires && selection.overlay.valid()
                    && foreground_window() == selection.overlay.window()
            }) {
                return Err("窗口预览已失效，请重新选择窗口。".into());
            }
        }
        self.applications.activate(window_id, allow_remote, &self.workspace, deadline)
    }

    pub(crate) fn close_external(&mut self, window_ids: &[String], deadline: Instant) -> Result<()> {
        self.refresh_applications(false)?;
        let _transaction = self.transaction()?;
        self.require_external_interaction()?;
        self.applications.close_windows(window_ids, &self.workspace, deadline)
    }

    pub(crate) fn read_jump_list(
        &mut self, id: u32, deadline: Instant, request: jump_lists::TaskRequest, wake: &Arc<Event>,
    ) -> Result<()> {
        self.signals.check()?;
        if self.jump_list.is_some() {
            return Err("另一个 Jump List 请求仍在读取，请稍后再试。".into());
        }
        // Leave time to return a timeout receipt before the client loses this request.
        let deadline = deadline.checked_sub(Duration::from_millis(300)).unwrap_or(deadline);
        if Instant::now() >= deadline {
            return Err("Jump List 请求已过期。".into());
        }
        self.jump_list = Some(jump_lists::PendingRead::start(id, deadline,
            self.journal.session.clone(), request, Arc::clone(wake))?);
        Ok(())
    }

    pub(crate) fn poll_jump_list(&mut self) {
        let Some(job) = self.jump_list.as_mut() else { return; };
        let result = job.poll();
        if job.finished {
            self.jump_list = None;
        }
        let Some((id, deadline, result)) = result else { return; };
        let result = result.and_then(|read| {
            self.signals.check()?;
            match read {
                jump_lists::TaskResponse::List { frame, diagnostics } => {
                    command::warn_jump_list(&diagnostics);
                    Ok(Some(frame))
                }
                jump_lists::TaskResponse::Execute(target, task) => {
                    let _transaction = self.transaction()?;
                    self.require_external_interaction()?;
                    self.applications.launch_jump_list(&task, &target, &self.workspace, deadline)?;
                    Ok(None)
                }
            }
        });
        match result {
            Ok(Some(frame)) => crate::emit_frame(&frame),
            Ok(None) => reply(id, Ok(serde_json::Value::Null)),
            Err(reason) => reply(id, Err(reason)),
        }
    }

    pub(crate) fn launch_external(
        &mut self,
        target: &str,
        app_id: &str,
        source_window_ids: Option<&[String]>,
        deadline: Instant,
    ) -> Result<()> {
        self.refresh_applications(source_window_ids.is_some())?;
        let _transaction = self.transaction()?;
        self.require_external_interaction()?;
        if let Some(ids) = source_window_ids {
            self.applications.require_local_launch_source(ids, &self.workspace)?;
        }
        self.applications.launch_external(target, app_id, &self.workspace, deadline)
    }

    pub(crate) fn shared_desktop_foreground(&self, foreground: HWND) -> bool {
        if foreground.is_null()
            || self.layers.as_ref().is_none_or(|layers| window_pid(foreground) != layers.icons.pid)
            || !["Progman", "WorkerW", "SHELLDLL_DefView", "SysListView32"]
                .contains(&class_name(foreground).as_str())
        {
            return false;
        }
        // Explorer 的前台 HWND 跨显示器共享；鼠标所在屏决定当前操作属于哪个桌面。
        let mut point: POINT = unsafe { zeroed() };
        if unsafe { GetCursorPos(&mut point) } == 0 {
            return false;
        }
        let target = self.journal.desktop_bounds;
        let rect = RECT {
            left: target.x,
            top: target.y,
            right: target.x + target.width,
            bottom: target.y + target.height,
        };
        let display = unsafe { MonitorFromRect(&rect, MONITOR_DEFAULTTONULL) };
        !display.is_null()
            && unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONULL) } == display
    }

    pub(crate) fn require_external_interaction(&self) -> Result<()> {
        let foreground = unsafe { GetForegroundWindow() };
        if !self.takeover
            || (!self.shared_desktop_foreground(foreground)
                && !self.journal.windows.iter().any(|saved| {
                    saved.identity.valid()
                        && (foreground == saved.identity.window()
                            || unsafe { GetAncestor(foreground, GA_ROOTOWNER) }
                                == saved.identity.window())
                }))
        {
            return Err("外部窗口操作需要当前桌面交互。".into());
        }
        if !external_input_released() {
            return Err("请释放按键后重新操作窗口。".into());
        }
        Ok(())
    }

    pub(crate) fn focus(&self, handle: &str, deadline: Instant) -> Result<()> {
        let window = parse_hwnd(handle)?;
        let saved = self.journal.overlay();
        if saved.identity.window() != window {
            return Err("desktop focus target is not registered in this session".into());
        }
        let validate = || -> Result<()> {
            self.signals.check()?;
            if !self.takeover
                || !saved.identity.valid()
                || !self.layers.as_ref().is_some_and(DesktopLayers::valid)
                || !unsafe { GetParent(window) }.is_null()
                || unsafe { IsWindowVisible(window) } == 0
            {
                return Err("desktop focus target is no longer an active stage".into());
            }
            let foreground = unsafe { GetForegroundWindow() };
            if !self.shared_desktop_foreground(foreground)
                && !self.journal.windows.iter().any(|registered| {
                    foreground == registered.identity.window()
                        || unsafe { IsChild(registered.identity.window(), foreground) } != 0
                })
            {
                return Err("desktop focus requires the desktop to be foreground".into());
            }
            Ok(())
        };
        let _transaction = MutexGuard::restoration()?;
        validate()?;
        require_deadline(deadline)?;
        if unsafe {
            SetWindowPos(
                window,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
        } == 0
        {
            return Err(failure("bring desktop interface forward"));
        }
        let foreground = unsafe { GetForegroundWindow() };
        let has_focus = || -> Result<bool> {
            if foreground_window() != window {
                return Ok(false);
            }
            let thread = unsafe { GetWindowThreadProcessId(window, null_mut()) };
            let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
            if unsafe { GetGUIThreadInfo(thread, &mut info) } == 0 {
                return Err(failure("verify desktop input focus"));
            }
            Ok(info.hwndFocus == window || unsafe { IsChild(window, info.hwndFocus) } != 0)
        };
        if foreground == window && has_focus()? {
            return Ok(());
        }
        let keys_up = || -> Result<()> {
            if !external_input_released() {
                return Err("desktop focus cannot change while modifiers or mouse buttons are held".into());
            }
            Ok(())
        };
        keys_up()?;
        let source = unsafe { GetCurrentThreadId() };
        let target = unsafe { GetWindowThreadProcessId(window, null_mut()) };
        if target == 0 || target == source {
            return Err("desktop focus target thread is invalid".into());
        }
        let mut message: MSG = unsafe { zeroed() };
        unsafe {
            PeekMessageW(&mut message, null_mut(), 0, 0, PM_NOREMOVE);
        }
        validate()?;
        keys_up()?;
        if unsafe { AttachThreadInput(source, target, 1) } == 0 {
            return Err(failure("attach desktop input thread"));
        }
        let attached = InputAttachment { source, target };
        let focused = (|| {
            validate()?;
            keys_up()?;
            require_deadline(deadline)?;
            unsafe {
                SetLastError(0);
                if SetForegroundWindow(window) == 0 {
                    return Err(failure("activate desktop interface"));
                }
                SetFocus(window);
            }
            let focus = unsafe { GetFocus() };
            if focus != window && unsafe { IsChild(window, focus) } == 0 {
                return Err(failure("set desktop input focus"));
            }
            Ok(())
        })();
        drop(attached);
        focused?;
        validate()?;
        if !has_focus()? {
            return Err("desktop input focus did not settle after detaching helper thread".into());
        }
        Ok(())
    }

    pub(crate) fn poll(&mut self) -> Result<()> {
        self.signals.check()?;
        if !fs::metadata(&self.path)
            .map_err(|error| format!("read live desktop journal: {error}"))?
            .is_file()
        {
            return Err("desktop journal is no longer a regular file".into());
        }
        if self.last_heartbeat.elapsed() > LEASE_DURATION {
            return Err("desktop main process heartbeat expired".into());
        }
        if self
            .guardian
            .try_wait()
            .map_err(|error| error.to_string())?
            .is_some()
        {
            return Err("desktop guardian exited".into());
        }
        if self
            .journal
            .windows
            .iter()
            .any(|saved| !saved.identity.valid())
        {
            return Err("desktop window was destroyed".into());
        }
        self.require_display()?;
        if self.preparing() { return self.poll_startup(); }
        self.refresh_applications(false)?;
        if self.takeover && self.last_shell_scan.elapsed() >= Duration::from_secs(1) {
            let _transaction = self.transaction()?;
            self.refresh_shell()?;
        }
        let foreground = unsafe { GetForegroundWindow() };
        let background = self.journal.background().identity.window();
        let overlay = self.journal.overlay().identity.window();
        let desktop_active = (self.takeover && self.shared_desktop_foreground(foreground))
            || foreground == background || unsafe { IsChild(background, foreground) } != 0;
        let active = foreground == overlay || unsafe { GetAncestor(foreground, GA_ROOTOWNER) } == overlay;
        let fullscreen = self.workspace.fullscreen(foreground);
        if self.takeover && self.tray.suspend(fullscreen) {
            let _transaction = self.transaction()?;
            self.tray.apply(&self.journal, self.tray_style.as_ref())?;
            self.publish_tray();
        }
        let stage_available = !fullscreen && (desktop_active || active);
        let state = (active && !fullscreen, stage_available, fullscreen);
        // 显示与位置消息会交错；跨轮复验异步校正的结果，沿用显示器的两像素 DPI 容差。
        let target = self.journal.desktop_bounds;
        let saved = self.journal.overlay();
        let visible = unsafe { IsWindowVisible(overlay) } != 0;
        let mut reposition = self.foreground.map(|value| value.2) != Some(fullscreen);
        if fullscreen || unsafe { IsIconic(overlay) } != 0 {
            self.overlay_geometry_pending = None;
        } else {
            let actual = rectangle(overlay)?;
            if actual.within_tolerance(target, 2) {
                self.overlay_geometry_pending = None;
            } else {
                if self.overlay_geometry_pending.get_or_insert_with(Instant::now).elapsed() >= OVERLAY_GEOMETRY_TIMEOUT {
                    return Err(format!("desktop overlay geometry did not settle: actual {actual:?}, expected {target:?}"));
                }
                reposition = true;
            }
        }
        if visible == fullscreen || reposition {
            let _transaction = self.transaction()?;
            visibility(&saved.identity, !fullscreen)?;
            if !fullscreen && unsafe { SetWindowPos(overlay, null_mut(), target.x, target.y,
                target.width, target.height, SWP_NOACTIVATE | SWP_NOZORDER | SWP_ASYNCWINDOWPOS) } == 0
            {
                return Err(failure("restore desktop overlay geometry"));
            }
        }
        if self.foreground != Some(state) {
            self.foreground = Some(state);
            emit(
                json!({ "event": "foreground", "active": state.0, "stage_available": state.1, "fullscreen": state.2 }),
            );
        }
        if let Some(style) = &mut self.tray_style {
            style.heartbeat(self.palette)?;
        }
        Ok(())
    }

    pub(crate) fn cancel_operations(&mut self) {
        self.clear_dock_preview();
        self.applications.cancel_operations();
        self.workspace.cancel_operations();
        self.jump_list = None;
    }

    pub(crate) fn cancel_interaction(&mut self) {
        self.applications.cancel_interaction();
        self.clear_dock_preview();
        if let Some(id) = self.jump_list.as_mut().and_then(jump_lists::PendingRead::cancel_execution) {
            reply(id, Err("Jump List 启动请求已取消。".into()));
        }
    }

    pub(crate) fn stop(&mut self) -> Result<()> {
        if self.stopped {
            return Ok(());
        }
        self.cancel_operations();
        restore_session(&self.path, &self.journal, &self.signals, true, None)?;
        retire_guardian(&mut self.guardian)?;
        self.stopped = true;
        Ok(())
    }

    pub(crate) fn refresh_shell(&mut self) -> Result<()> {
        if !self.takeover {
            return Ok(());
        }
        self.require_display()?;
        let current = shell_windows(self.journal.desktop_bounds)?;
        let original_size = self.journal.shell.len();
        self.journal.shell.retain(Identity::valid);
        self.journal.regions.retain(|saved| saved.identity.valid());
        self.journal.tray_placements.retain(|saved| saved.identity.valid());
        let mut changed = self.journal.shell.len() != original_size;
        let mut released = Vec::new();
        for item in &self.journal.shell {
            let saved_placement = self.journal.tray_placements.iter().find(|saved| saved.identity.handle == item.handle);
            let moved_by_host = !self.preparing() && saved_placement.is_some_and(|saved| saved.monitor == self.journal.desktop_bounds);
            if !moved_by_host && !current.iter().any(|live| live.same_window(item)) {
                if self.preparing() {
                    released.push(item.handle);
                    continue;
                }
                if let Some(saved) = saved_placement {
                    saved.restore()?;
                }
                if let Some(saved) = self
                    .journal
                    .regions
                    .iter()
                    .find(|saved| saved.identity.handle == item.handle)
                {
                    self.journal.restore_region(saved)?;
                }
                visibility(item, item.visible)?;
                released.push(item.handle);
            }
        }
        if !released.is_empty() {
            self.journal.shell.retain(|item| !released.contains(&item.handle));
            self.journal
                .regions
                .retain(|saved| !released.contains(&saved.identity.handle));
            self.journal.tray_placements.retain(|saved| !released.contains(&saved.identity.handle));
            changed = true;
        }
        for item in current {
            if !self.journal.shell.iter().any(|saved| saved.same_window(&item)) {
                self.journal.capture_shell(item)?;
                changed = true;
            }
        }
        let style_matches = self.tray_style.as_ref().map_or(self.journal.shell.is_empty(),
            |style| style.matches_target(&self.journal.shell));
        let mut rediscovered = false;
        if !style_matches {
            if let Some(style) = &mut self.tray_style {
                rediscovered = style.needs_rediscovery(&self.journal.shell)?;
                if !style.release_for_rebind(self.startup.as_ref().map(|start| start.deadline))? {
                    if changed { self.journal.save(&self.path)?; }
                    return Ok(());
                }
            }
            self.tray_style = None;
            self.tray_style = TrayStyle::prepare(&self.journal, self.palette)?;
            if let Some(start) = &mut self.startup {
                start.requires_taskbar |= self.tray_style.is_some();
            }
            self.journal.tray_style = self.tray_style.as_ref().map(TrayStyle::record);
            changed = true;
        }
        if changed {
            self.journal.save(&self.path)?;
        }
        if !style_matches {
            if let Some(style) = &mut self.tray_style {
                style.begin(rediscovered)?;
            }
        }
        if !self.preparing() {
            self.tray.refresh(&self.journal)?;
            self.tray.apply(&self.journal, self.tray_style.as_ref())?;
            self.publish_tray();
        }
        self.last_shell_scan = Instant::now();
        Ok(())
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Err(error) = self.stop() {
            log_restoration_diagnostic(&self.path, &error);
        }
    }
}

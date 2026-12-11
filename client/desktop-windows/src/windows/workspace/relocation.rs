use super::*;
use std::cell::RefCell;
use std::sync::{Arc, Weak};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};

const MAX_OPERATIONS: usize = 16;

pub(super) enum NativeStep {
    Position(Bounds),
    Placement(WINDOWPLACEMENT),
    Focus(FocusPlan),
}

struct Ticket {
    cancelled: AtomicBool,
    busy: AtomicBool,
}

#[derive(Default)]
pub(super) struct Operations {
    tickets: RefCell<HashMap<usize, Weak<Ticket>>>,
    pub(super) restoring: Option<Arc<Event>>,
}

impl Operations {
    pub(super) fn active(&self, window: HWND) -> bool {
        self.tickets.borrow().get(&(window as usize)).and_then(Weak::upgrade).is_some()
    }

    pub(super) fn cancel_window(&self, window: HWND) {
        if let Some(ticket) = self.tickets.borrow().get(&(window as usize)).and_then(Weak::upgrade) {
            ticket.cancelled.store(true, Ordering::Release);
        }
    }

    pub(super) fn cancel_all(&self) {
        for ticket in self.tickets.borrow().values().filter_map(Weak::upgrade) {
            ticket.cancelled.store(true, Ordering::Release);
        }
    }

    pub(super) fn reap(&self) {
        self.tickets.borrow_mut().retain(|_, ticket| ticket.strong_count() != 0);
    }

    fn busy(&self) -> usize {
        self.tickets.borrow().values().filter_map(Weak::upgrade)
            .filter(|ticket| ticket.busy.load(Ordering::Acquire)).count()
    }

    fn reserve(&self, identity: &Identity) -> WindowDispatch<Reservation> {
        if !identity.valid() {
            return Err("程序窗口已关闭或改变，停止调整位置。".into());
        }
        self.reap();
        let handle = identity.handle as usize;
        if self.busy() >= MAX_OPERATIONS {
            return Ok(None);
        }
        let mut tickets = self.tickets.borrow_mut();
        if let Some(previous) = tickets.get(&handle).and_then(Weak::upgrade) {
            if previous.busy.load(Ordering::Acquire) {
                return Ok(None);
            }
            previous.cancelled.store(true, Ordering::Release);
        }
        let ticket = Arc::new(Ticket { cancelled: AtomicBool::new(false), busy: AtomicBool::new(true) });
        tickets.insert(handle, Arc::downgrade(&ticket));
        Ok(Some(Reservation { identity: identity.clone(), ticket }))
    }

    pub(super) fn start(&self, identity: &Identity, steps: Vec<NativeStep>) -> WindowDispatch<NativeTask> {
        self.reserve(identity)?.map(|reservation| reservation.start(steps, self)).transpose()
    }

    fn spawn(&self, identity: &Identity, ticket: &Arc<Ticket>, steps: Vec<NativeStep>) -> Result<Receiver<Result<FocusOutcome>>> {
        require_active(&ticket.cancelled, self.restoring.as_deref())?;
        let identity = identity.clone();
        let worker = Arc::clone(ticket);
        let restoring = self.restoring.clone();
        let (sender, receiver) = channel();
        thread::Builder::new().name("desktop-window-placement".into()).spawn(move || {
            let result = execute(&identity, &worker.cancelled, restoring.as_deref(), steps);
            // The window call has returned. A new operation can take the slot even before this reply is consumed.
            worker.busy.store(false, Ordering::Release);
            let _ = sender.send(result);
        }).map_err(|error| format!("无法启动窗口位置处理: {error}"))?;
        Ok(receiver)
    }
}

struct Reservation {
    identity: Identity,
    ticket: Arc<Ticket>,
}

impl Reservation {
    fn start(self, steps: Vec<NativeStep>, operations: &Operations) -> Result<NativeTask> {
        let receiver = operations.spawn(&self.identity, &self.ticket, steps)?;
        Ok(NativeTask { ticket: self.ticket, receiver, acknowledged: None })
    }
}

impl Drop for Operations {
    fn drop(&mut self) {
        self.cancel_all();
    }
}

fn require_active(cancelled: &AtomicBool, restoring: Option<&Event>) -> Result<()> {
    if cancelled.load(Ordering::Acquire)
        || restoring.map(Event::signalled).transpose()?.unwrap_or(false)
    {
        cancelled.store(true, Ordering::Release);
        return Err("窗口操作已取消或桌面恢复已开始。".into());
    }
    Ok(())
}

fn execute(identity: &Identity, cancelled: &AtomicBool, restoring: Option<&Event>, steps: Vec<NativeStep>) -> Result<FocusOutcome> {
    if unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }
        .is_null()
    {
        return Err(failure("设置窗口位置线程 DPI 失败"));
    }
    for step in steps {
        require_active(cancelled, restoring)?;
        if !identity.valid() {
            return Err("程序窗口已关闭或改变，停止调整位置。".into());
        }
        require_active(cancelled, restoring)?;
        // 不带 ASYNC：调用本身返回后才确认该阶段完成，等待留在独立线程。
        let accepted = match step {
            NativeStep::Position(area) => unsafe {
                SetWindowPos(
                    identity.window(),
                    null_mut(),
                    area.x,
                    area.y,
                    area.width,
                    area.height,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                )
            },
            NativeStep::Placement(mut placement) => {
                placement.flags &= !WPF_ASYNCWINDOWPLACEMENT;
                unsafe { SetWindowPlacement(identity.window(), &placement) }
            }
            NativeStep::Focus(plan) => {
                return focus(identity, &plan, cancelled, restoring);
            }
        };
        let error = (accepted == 0).then(|| failure("Windows 未能调整程序窗口位置"));
        require_active(cancelled, restoring)?;
        if let Some(error) = error {
            return Err(error);
        }
    }
    require_active(cancelled, restoring)?;
    Ok(FocusOutcome::Submitted)
}

#[derive(Clone, Copy)]
pub(in super::super) enum FocusOutcome {
    Submitted,
    Deferred,
    Cancelled,
}

pub(in super::super) struct NativeTask {
    ticket: Arc<Ticket>,
    receiver: Receiver<Result<FocusOutcome>>,
    acknowledged: Option<FocusOutcome>,
}

impl NativeTask {
    pub(super) fn cancelled(&self) -> bool {
        self.ticket.cancelled.load(Ordering::Acquire)
    }

    pub(in super::super) fn poll_acknowledgement(&mut self) -> Result<Option<FocusOutcome>> {
        if self.cancelled() {
            return Err("窗口位置请求已取消。".into());
        }
        if self.acknowledged.is_none() {
            match self.receiver.try_recv() {
                Ok(result) => self.acknowledged = Some(result?),
                Err(TryRecvError::Empty) => return Ok(None),
                Err(TryRecvError::Disconnected) => return Err("窗口位置处理线程意外结束。".into()),
            }
        }
        Ok(self.acknowledged)
    }

    pub(super) fn poll(&mut self) -> Result<bool> {
        self.poll_acknowledgement().map(|result| result.is_some())
    }

    fn next(&mut self, identity: &Identity, operations: &Operations, step: NativeStep) -> Result<bool> {
        if operations.busy() >= MAX_OPERATIONS || self.ticket.busy.swap(true, Ordering::AcqRel) {
            return Ok(false);
        }
        match operations.spawn(identity, &self.ticket, vec![step]) {
            Ok(receiver) => self.receiver = receiver,
            Err(error) => {
                self.ticket.busy.store(false, Ordering::Release);
                return Err(error);
            }
        }
        self.acknowledged = None;
        Ok(true)
    }
}

struct FocusPlacement {
    device: String,
    work_area: Option<Bounds>,
}

impl FocusPlacement {
    fn capture(window: HWND, workspace: &Workspace) -> Self {
        Self {
            device: workspace.display.device.clone(),
            work_area: workspace.placed(window).then_some(workspace.current()),
        }
    }

    fn satisfied(&self, window: HWND) -> bool {
        (unsafe { IsIconic(window) } == 0)
            && info(unsafe { MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) })
                .is_ok_and(|value| on_device(&value, &self.device))
            && self.work_area.is_none_or(|area| visible_bounds(window).is_ok_and(|visual| contains(Bounds {
                x: area.x - 2, y: area.y - 2, width: area.width + 4, height: area.height + 4,
            }, visual)))
    }
}

enum FocusReadiness {
    Ready,
    Deferred,
    Cancelled,
}

pub(super) struct FocusPlan {
    root: Identity,
    foreground_at_request: usize,
    root_placement: FocusPlacement,
    target_placement: FocusPlacement,
    deadline: Instant,
}

fn require_focus(identity: &Identity, plan: &FocusPlan, cancelled: &AtomicBool, restoring: Option<&Event>) -> Result<FocusReadiness> {
    require_active(cancelled, restoring)?;
    let root = &plan.root;
    if !identity.valid() || !root.valid() {
        return Err("程序窗口已关闭或改变，停止激活。".into());
    }
    if unsafe { IsWindowVisible(identity.window()) == 0 || IsWindowEnabled(identity.window()) == 0 } {
        return Ok(FocusReadiness::Deferred);
    }
    let foreground = foreground_window();
    if foreground.is_null() {
        return Ok(FocusReadiness::Deferred);
    }
    if foreground as usize != plan.foreground_at_request && !owned_by(foreground, root.window()) {
        return Ok(FocusReadiness::Cancelled);
    }
    if !owned_by(identity.window(), root.window()) {
        return Err("程序窗口所属分支已改变，停止激活。".into());
    }
    if !plan.root_placement.satisfied(root.window()) || !plan.target_placement.satisfied(identity.window()) {
        return Ok(FocusReadiness::Deferred);
    }
    require_active(cancelled, restoring)?;
    Ok(FocusReadiness::Ready)
}

fn focus(identity: &Identity, plan: &FocusPlan, cancelled: &AtomicBool, restoring: Option<&Event>) -> Result<FocusOutcome> {
    match require_focus(identity, plan, cancelled, restoring)? {
        FocusReadiness::Ready => {},
        FocusReadiness::Deferred => return Ok(FocusOutcome::Deferred),
        FocusReadiness::Cancelled => return Ok(FocusOutcome::Cancelled),
    }
    require_deadline(plan.deadline)?;
    let accepted = unsafe { SetForegroundWindow(identity.window()) } != 0;
    require_active(cancelled, restoring)?;
    if !accepted {
        match require_focus(identity, plan, cancelled, restoring)? {
            FocusReadiness::Deferred => return Ok(FocusOutcome::Deferred),
            FocusReadiness::Cancelled => return Ok(FocusOutcome::Cancelled),
            FocusReadiness::Ready if owned_by(foreground_window(), identity.window()) => return Ok(FocusOutcome::Submitted),
            FocusReadiness::Ready => {},
        }
        return Err("Windows 拒绝切换到该程序窗口。".into());
    }
    Ok(FocusOutcome::Submitted)
}

pub(in super::super) struct FocusReservation(Reservation);

impl FocusReservation {
    pub(super) fn reserve(identity: &Identity, workspace: &Workspace) -> WindowDispatch<Self> {
        workspace.operations.reserve(identity).map(|reservation| reservation.map(Self))
    }

    pub(in super::super) fn start(self, root: &Identity, target: &Identity, foreground_at_request: usize, workspace: &Workspace, deadline: Instant) -> Result<NativeTask> {
        if !self.0.identity.same_window(target) {
            return Err("预留的程序窗口身份已改变。".into());
        }
        self.0.start(vec![NativeStep::Focus(FocusPlan {
            root: root.clone(),
            foreground_at_request,
            root_placement: FocusPlacement::capture(root.window(), workspace),
            target_placement: FocusPlacement::capture(target.window(), workspace),
            deadline,
        })], &workspace.operations)
    }
}

impl Drop for NativeTask {
    fn drop(&mut self) {
        self.ticket.cancelled.store(true, Ordering::Release);
    }
}

pub(super) struct RelocationPlan {
    pub(super) identity: Identity,
    pub(super) target: Bounds,
    pub(super) work_area: Bounds,
    pub(super) maximized: bool,
    pub(super) destination_dpi: u32,
}

pub(in super::super) struct WindowRelocation {
    pub(super) plan: RelocationPlan,
    task: NativeTask,
    corrected: bool,
}

impl WindowRelocation {
    pub(super) fn start(plan: RelocationPlan, steps: Vec<NativeStep>, workspace: &Workspace) -> WindowDispatch<Self> {
        let Some(task) = workspace.operations.start(&plan.identity, steps)? else { return Ok(None); };
        Ok(Some(Self { plan, task, corrected: false }))
    }

    pub(in super::super) fn poll(&mut self, workspace: &Workspace) -> Result<bool> {
        if !self.plan.identity.valid() {
            return Err("程序窗口已关闭或改变，无法完成移动。".into());
        }
        if workspace.current() != self.plan.work_area {
            return Err("桌面工作区已改变，停止调整窗口位置。".into());
        }
        workspace.monitor()?;
        if !self.task.poll()? {
            return Ok(false);
        }
        let window = self.plan.identity.window();
        if !workspace.on_display(window) || unsafe { IsIconic(window) } != 0 {
            return Ok(false);
        }
        let dpi = unsafe { GetDpiForWindow(window) };
        let awareness = unsafe {
            GetAwarenessFromDpiAwarenessContext(GetWindowDpiAwarenessContext(window))
        };
        if awareness == DPI_AWARENESS_PER_MONITOR_AWARE && dpi != self.plan.destination_dpi {
            return Ok(false);
        }
        if (unsafe { IsZoomed(window) } != 0) != self.plan.maximized {
            return Err("程序窗口状态已改变，未继续调整位置。".into());
        }
        let mut placement: WINDOWPLACEMENT = unsafe { zeroed() };
        placement.length = size_of::<WINDOWPLACEMENT>() as u32;
        if unsafe { GetWindowPlacement(window, &mut placement) } == 0 {
            return Err(failure("复核程序窗口位置失败"));
        }
        if (bounds(placement.rcNormalPosition).within_tolerance(self.plan.target, 2) || self.corrected)
            && workspace.placed(window)
        {
            return Ok(true);
        }
        if !self.corrected {
            placement.rcNormalPosition = rect(self.plan.target);
            placement.flags = 0;
            placement.showCmd = SW_SHOWNA as u32;
            self.corrected = self.task.next(&self.plan.identity, &workspace.operations, NativeStep::Placement(placement))?;
        }
        Ok(false)
    }
}

pub(super) struct WindowConstraint {
    pub(super) deadline: Instant,
    pub(super) identity: Identity,
    pub(super) task: NativeTask,
}


pub(in super::super) struct WindowRestoration {
    identity: Identity,
    maximized: bool,
    task: Option<NativeTask>,
}

impl WindowRestoration {
    pub(super) fn start(identity: Identity, placement: WINDOWPLACEMENT, maximized: bool, workspace: &Workspace) -> WindowDispatch<Self> {
        let task = if unsafe { IsIconic(identity.window()) } != 0 {
            let Some(task) = workspace.operations.start(&identity, vec![NativeStep::Placement(placement)])? else { return Ok(None); };
            Some(task)
        } else {
            None
        };
        Ok(Some(Self { identity, maximized, task }))
    }

    pub(in super::super) fn poll(&mut self, workspace: &Workspace) -> Result<bool> {
        if !self.identity.valid() {
            return Err("程序窗口已关闭或改变，无法完成还原。".into());
        }
        workspace.monitor()?;
        if let Some(task) = &mut self.task {
            if !task.poll()? {
                return Ok(false);
            }
        }
        if unsafe { IsIconic(self.identity.window()) } != 0 {
            return Ok(false);
        }
        if !workspace.on_display(self.identity.window()) {
            return Err("程序窗口已离开所选屏幕，停止还原。".into());
        }
        if (unsafe { IsZoomed(self.identity.window()) } != 0) != self.maximized {
            return Err("程序窗口还原状态已改变。".into());
        }
        Ok(true)
    }
}

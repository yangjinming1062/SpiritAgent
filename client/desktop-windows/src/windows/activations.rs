use super::*;
use super::super::workspace::{FocusOutcome, NativeTask, FocusReservation, WindowRestoration};

#[derive(Clone, Copy)]
enum PlacementGoal {
    OnDisplay,
    WorkArea,
}

impl PlacementGoal {
    fn for_window(window: HWND, workspace: &Workspace, local_only: bool) -> Self {
        if local_only || workspace.on_display(window) { Self::OnDisplay } else { Self::WorkArea }
    }

    fn satisfied(self, window: HWND, workspace: &Workspace) -> bool {
        match self {
            Self::OnDisplay => workspace.on_display(window) && unsafe { IsIconic(window) } == 0,
            Self::WorkArea => workspace.placed(window),
        }
    }

    fn refresh(&mut self, window: HWND, workspace: &Workspace, local_only: bool) {
        if !local_only && !workspace.on_display(window) {
            *self = Self::WorkArea;
        }
    }
}

struct ActivationTarget {
    identity: Identity,
    goal: PlacementGoal,
}

enum Placement {
    Moving(WindowRelocation),
    Restoring(WindowRestoration),
}

impl Placement {
    fn poll(&mut self, workspace: &Workspace) -> Result<bool> {
        match self {
            Self::Moving(window) => window.poll(workspace),
            Self::Restoring(window) => window.poll(workspace),
        }
    }
}

enum Phase {
    Preparing,
    ReservingFocus,
    Authorizing(FocusReservation),
    Focusing(NativeTask),
    VerifyingFocus,
}

pub(in super::super) enum FocusAuthorization {
    Accepted,
    Deferred,
    Stale,
    Completed,
}

impl FocusAuthorization {
    pub(in super::super) fn as_str(&self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Deferred => "deferred",
            Self::Stale => "stale",
            Self::Completed => "completed",
        }
    }
}

pub(super) struct PendingActivation {
    root: Identity,
    root_goal: PlacementGoal,
    target: Option<ActivationTarget>,
    activation_id: String,
    authorization_revision: u64,
    authorization_id: Option<String>,
    window_id: String,
    parent_pid: u32,
    local_only: bool,
    foreground_at_request: usize,
    phase: Phase,
    placement: Option<Placement>,
    deadline: Instant,
}

impl PendingActivation {
    pub(super) fn start(
        root: Identity,
        activation_id: String,
        window_id: String,
        parent_pid: u32,
        local_only: bool,
        workspace: &Workspace,
    ) -> Self {
        Self {
            root_goal: PlacementGoal::for_window(root.window(), workspace, local_only),
            root,
            target: None,
            activation_id,
            authorization_revision: 0,
            authorization_id: None,
            window_id,
            parent_pid,
            local_only,
            foreground_at_request: foreground_window() as usize,
            phase: Phase::Preparing,
            placement: None,
            deadline: Instant::now() + Duration::from_secs(10),
        }
    }

    pub(super) fn root(&self) -> &Identity {
        &self.root
    }

    fn replan(&mut self, phase: Phase) {
        // 任何重新准备都释放原预留并废弃授权；重试必须取得新的前台授权。
        self.authorization_id = None;
        self.placement = None;
        self.phase = phase;
    }

    pub(super) fn authorize(&mut self, activation_id: &str, granted: bool, workspace: &Workspace, deadline: Instant) -> Result<FocusAuthorization> {
        if self.authorization_id.as_deref() != Some(activation_id) {
            return Ok(FocusAuthorization::Stale);
        }
        require_deadline(deadline)?;
        // 授权往返期间窗口、模态分支和用户前台都可能变化，执行前复用同一状态检查。
        if self.poll(workspace)? {
            return Ok(FocusAuthorization::Completed);
        }
        if self.authorization_id.as_deref() != Some(activation_id) {
            return Ok(FocusAuthorization::Deferred);
        }
        if !granted || foreground_window().is_null() {
            self.replan(Phase::ReservingFocus);
            return Ok(FocusAuthorization::Deferred);
        }
        let phase = std::mem::replace(&mut self.phase, Phase::ReservingFocus);
        let Phase::Authorizing(reservation) = phase else {
            self.phase = phase;
            return Ok(FocusAuthorization::Stale);
        };
        self.authorization_id = None;
        let target = self.target.as_ref().ok_or("程序激活目标丢失。")?;
        self.phase = Phase::Focusing(reservation.start(&self.root, &target.identity,
            self.foreground_at_request, workspace, deadline.min(self.deadline))?);
        Ok(FocusAuthorization::Accepted)
    }

    pub(super) fn involves(&self, handle: usize) -> bool {
        self.root.handle as usize == handle
            || self.target.as_ref().is_some_and(|target| target.identity.handle as usize == handle)
    }

    fn settle_window(&mut self, window: HWND, goal: PlacementGoal, workspace: &Workspace) -> Result<bool> {
        if let Some(placement) = &mut self.placement {
            if !placement.poll(workspace)? {
                return Ok(false);
            }
            self.placement = None;
        }
        if goal.satisfied(window, workspace) {
            return Ok(true);
        }
        self.placement = match goal {
            PlacementGoal::OnDisplay => workspace.restore_window(window)?.map(Placement::Restoring),
            PlacementGoal::WorkArea => workspace.move_to_display(window)?.map(Placement::Moving),
        };
        Ok(false)
    }

    pub(super) fn poll(&mut self, workspace: &Workspace) -> Result<bool> {
        if Instant::now() >= self.deadline {
            return Err("窗口在规定时间内未取得前台，请重新选择。".into());
        }
        let root = self.root.window();
        if !self.root.valid() {
            return Err("程序窗口已关闭或改变，已停止窗口操作。".into());
        }
        workspace.monitor()?;
        if self.local_only && !workspace.on_display(root) {
            return Err("程序窗口已移出交互屏，请重新选择。".into());
        }
        let foreground = foreground_window();
        if foreground.is_null() {
            return Ok(false);
        }
        if self.foreground_at_request == 0 {
            if window_pid(foreground) != self.parent_pid && !owned_by(foreground, root) {
                return Ok(true);
            }
            self.foreground_at_request = foreground as usize;
        }
        if (foreground as usize != self.foreground_at_request && !owned_by(foreground, root))
            || workspace.user_moving(root)
        {
            return Ok(true);
        }

        if self.target.is_some() && !self.root_goal.satisfied(root, workspace) {
            self.target = None;
            self.replan(Phase::Preparing);
        }
        if let Some(target) = &self.target {
            let window = target.identity.window();
            if self.local_only && !workspace.on_display(window) {
                return Err("程序弹窗已移出交互屏，请重新选择。".into());
            }
            if workspace.user_moving(window) {
                return Ok(true);
            }
            if !target.identity.valid() || activation_target(root)? != Some(window) {
                self.target = None;
                self.replan(Phase::Preparing);
            }
        }

        if self.target.is_none() {
            self.root_goal.refresh(root, workspace, self.local_only);
            if !self.settle_window(root, self.root_goal, workspace)? {
                return Ok(false);
            }
            let Some(window) = activation_target(root)? else { return Ok(false); };
            if self.local_only && !workspace.on_display(window) {
                return Err("程序弹窗在其他屏幕，请重新选择。".into());
            }
            self.target = Some(ActivationTarget {
                identity: if window == root { self.root.clone() } else { Identity::capture(window)? },
                goal: if window == root { self.root_goal } else { PlacementGoal::for_window(window, workspace, self.local_only) },
            });
        }
        let target = self.target.as_mut().ok_or("程序激活目标丢失。")?;
        let window = target.identity.window();
        target.goal.refresh(window, workspace, self.local_only);
        let goal = target.goal;
        if !matches!(self.phase, Phase::Preparing) && !goal.satisfied(window, workspace) {
            self.replan(Phase::Preparing);
        }
        if matches!(self.phase, Phase::Preparing) {
            if !self.settle_window(window, goal, workspace)? {
                return Ok(false);
            }
            self.phase = Phase::ReservingFocus;
        }
        if owned_by(foreground, window) {
            return Ok(true);
        }

        match &mut self.phase {
            Phase::ReservingFocus => {
                let target = self.target.as_ref().ok_or("程序激活目标丢失。")?;
                let Some(reservation) = workspace.reserve_focus(&target.identity)? else { return Ok(false); };
                self.authorization_revision += 1;
                let authorization_id = format!("{}:{}", self.activation_id, self.authorization_revision);
                self.authorization_id = Some(authorization_id.clone());
                self.phase = Phase::Authorizing(reservation);
                emit(json!({ "event": "external_focus", "activation_id": authorization_id, "operation_id": self.activation_id,
                    "authorization_revision": self.authorization_revision, "window_id": self.window_id }));
            }
            Phase::Focusing(request) => match request.poll_acknowledgement()? {
                Some(FocusOutcome::Submitted) => self.phase = Phase::VerifyingFocus,
                Some(FocusOutcome::Deferred) => self.replan(Phase::ReservingFocus),
                Some(FocusOutcome::Cancelled) => return Ok(true),
                None => {}
            },
            _ => {}
        }
        Ok(false)
    }
}

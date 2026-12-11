use super::session::Session;
use super::*;

pub(crate) fn warn_jump_list(diagnostics: &[String]) {
    for diagnostic in diagnostics {
        emit(json!({ "event": "warning", "notify": false, "reason": format!("Jump List: {diagnostic}") }));
    }
}

pub(crate) fn execute_command(
    path: &Path,
    session: &mut Option<Session>,
    command: Command,
    id: u32,
    deadline: Instant,
    wake: &Arc<Event>,
) -> Result<Option<serde_json::Value>> {
    match command {
        Command::Prepare { parent_pid, takeover, palette, windows, work_area } => {
            if session.is_some() {
                return Err("desktop host is already running".into());
            }
            *session = Some(Session::prepare(path, parent_pid, takeover, palette, &windows, work_area, deadline)?);
        }
        Command::Stop {} => {
            if let Some(active) = session {
                active.stop()?;
            }
        }
        Command::CancelExternalInteraction {} => {
            if let Some(active) = session {
                active.cancel_interaction();
            }
        }
        command => return execute_session(
            session.as_mut().ok_or("desktop is not running")?, command, id, deadline, wake,
        ),
    }
    Ok(Some(serde_json::Value::Null))
}

fn execute_session(
    active: &mut Session,
    command: Command,
    id: u32,
    deadline: Instant,
    wake: &Arc<Event>,
) -> Result<Option<serde_json::Value>> {
    match command {
        Command::Heartbeat {} => active.heartbeat()?,
        Command::Commit { palette } => active.request_commit(palette, deadline)?,
        _ if active.preparing() => return Err("桌面模式正在准备。".into()),
        Command::SetPalette { palette } => active.set_palette(palette, deadline)?,
        Command::SetTrayLayout { layout } => active.set_tray_layout(layout, deadline)?,
        Command::SetDockPreview { layout } => active.set_dock_preview(layout, deadline)?,
        Command::Focus { handle } => active.focus(&handle, deadline)?,
        Command::RefreshApplications {} => active.refresh_applications(true)?,
        Command::ActivateExternal { window_id, allow_remote, preview_request_id } => {
            let activation_id = active.activate_external(&window_id, allow_remote, preview_request_id, deadline)?;
            return Ok(Some(json!({ "activation_id": activation_id })));
        }
        Command::AuthorizeExternalFocus { activation_id, granted } => {
            let _transaction = active.transaction()?;
            let status = active.applications.authorize_focus(&activation_id, granted, &active.workspace, deadline)?;
            return Ok(Some(json!({ "status": status.as_str() })));
        }
        Command::LaunchExternal { target, app_id, source_window_ids } =>
            active.launch_external(&target, &app_id, source_window_ids.as_deref(), deadline)?,
        Command::CloseExternal { window_ids } => active.close_external(&window_ids, deadline)?,
        Command::GetJumpListTasks { target } => {
            active.read_jump_list(id, deadline, jump_lists::TaskRequest::List(target), wake)?;
            return Ok(None);
        }
        Command::ActivateJumpListTask { target, task_id, source_name } => {
            active.read_jump_list(id, deadline, jump_lists::TaskRequest::Execute { target, task_id, source_name }, wake)?;
            return Ok(None);
        }
        _ => return Err("invalid desktop session command".into()),
    }
    Ok(Some(serde_json::Value::Null))
}

pub(crate) fn interrupt_session(active: Option<&mut Session>, marker: &str, reason: String) -> String {
    let Some(active) = active else {
        return reason;
    };
    active.cancel_operations();
    match restore_session(&active.path, &active.journal, &active.signals, true, Some(marker)) {
        Ok(()) => reason,
        Err(error) => format!("{reason}; restoration: {error}"),
    }
}

//! 解析安装脚本路径：dev checkout → bundle.resources → 嵌入 payload zip；不自联网。

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use tempfile::TempDir;

use crate::embedded_payload;

#[path = "../payload_layout.rs"]
mod payload_layout;

#[derive(Debug, Clone, Copy)]
pub enum ScriptKind {
    Ps1,
    Sh,
}

impl ScriptKind {
    pub fn for_current_os() -> Self {
        if cfg!(target_os = "windows") {
            Self::Ps1
        } else {
            Self::Sh
        }
    }

    pub(crate) fn filename(&self) -> &'static str {
        match self {
            Self::Ps1 => "install.ps1",
            Self::Sh => "install.sh",
        }
    }
}

pub enum Payload {
    Bundled(PathBuf),
    Extracted(TempDir),
}

impl Payload {
    pub fn path(&self) -> &Path {
        match self {
            Self::Bundled(path) => path,
            Self::Extracted(dir) => dir.path(),
        }
    }
}

fn remove_previous_payload(home: &Path) -> std::io::Result<()> {
    let cache = home.join("bootstrap-payload");
    let payload = cache.join("payload");
    for path in [&cache, &payload] {
        match path.symlink_metadata() {
            Ok(metadata) if metadata.file_type().is_dir() => {}
            Ok(_) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    // 仅此子目录由单 EXE 自行解压；Home 和缓存根中的其它内容归原所有者。
    std::fs::remove_dir_all(payload)
}

/// 每次安装只选择一次载荷根目录。开发脚本可覆盖该目录内的脚本。
pub fn resolve(resource_dir: Option<&Path>, kind: ScriptKind) -> Result<(PathBuf, Payload)> {
    if matches!(kind, ScriptKind::Ps1) {
        if let Err(error) = remove_previous_payload(&crate::paths::spiritagent_home()) {
            tracing::warn!(%error, "could not reclaim previous installer payload");
        }
    }
    let dev_script = std::env::var_os("SPIRITAGENT_SETUP_DEV_REPO_ROOT")
        .map(|root| PathBuf::from(root).join("installer").join(kind.filename()))
        .filter(|path| path.is_file());
    let desktop_ext = if cfg!(target_os = "windows") { "exe" } else { "dmg" };
    let bundled = resource_dir
        .map(|dir| dir.join("payload"))
        .filter(|dir| payload_layout::files(dir, desktop_ext).is_ok());
    let payload = match bundled {
        Some(path) => Payload::Bundled(path),
        None => Payload::Extracted(embedded_payload::extract()?),
    };
    let script = match dev_script {
        Some(path) => path,
        None => resolve_bundled(payload.path(), kind)?,
    };
    tracing::info!(?script, payload = ?payload.path(), "resolved installation source");
    Ok((script, payload))
}

/// 从本次选定的载荷读取安装脚本。
fn resolve_bundled(payload: &Path, kind: ScriptKind) -> Result<PathBuf> {
    let script_path = payload.join(kind.filename());
    if script_path.is_file() {
        return Ok(script_path);
    }
    Err(anyhow!(
        "install script not found in Tauri bundle: {}",
        script_path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn unique_tmp_dir(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "spiritagent-install-script-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&base).unwrap();
        base
    }

    #[test]
    fn resolve_bundled_returns_script_in_payload() {
        let tmp = unique_tmp_dir("bundled-ok");
        let payload = tmp.join("payload");
        fs::create_dir_all(&payload).unwrap();
        fs::write(payload.join("install.sh"), b"#!/bin/sh\necho fake\n").unwrap();

        let resolved = resolve_bundled(&payload, ScriptKind::Sh).unwrap();
        assert!(resolved.ends_with("install.sh"));

        let _ = fs::remove_dir_all(&tmp);
    }

    /// 缺 payload/ 时返回 Err，使上层 fallback 到 embedded_payload。
    #[test]
    fn resolve_bundled_errors_when_payload_missing() {
        let tmp = unique_tmp_dir("bundled-missing");
        let err = resolve_bundled(&tmp, ScriptKind::Ps1).unwrap_err();
        let msg = format!("{err:#}");
        assert!(
            msg.contains("install script not found in Tauri bundle"),
            "unexpected error: {msg}"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn script_kind_filename_round_trip() {
        assert_eq!(ScriptKind::Ps1.filename(), "install.ps1");
        assert_eq!(ScriptKind::Sh.filename(), "install.sh");
    }
}

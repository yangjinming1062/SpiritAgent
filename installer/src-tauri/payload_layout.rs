use std::fs;
use std::io::{Error, ErrorKind, Result};
use std::path::{Path, PathBuf};

/// 构建和安装只选择三个脚本、一个 Runner wheel 和一个本平台桌面包。
pub fn files(src: &Path, desktop_ext: &str) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for script in ["install.sh", "install.ps1", "install_runner.py"] {
        let path = src.join(script);
        if !path.symlink_metadata()?.is_file() {
            return Err(Error::new(
                ErrorKind::InvalidData,
                format!("expected regular script: {script}"),
            ));
        }
        files.push(path);
    }
    for (dir, prefix, extension) in [
        ("runner", "spirit_agent-", "whl"),
        ("client", "", desktop_ext),
    ] {
        let root = src.join(dir);
        let invalid = || {
            Error::new(
                ErrorKind::InvalidData,
                format!(
                    "expected one regular {extension} artifact in {}",
                    root.display()
                ),
            )
        };
        if !root.symlink_metadata()?.is_dir() {
            return Err(invalid());
        }
        let mut artifact = None;
        for entry in fs::read_dir(&root)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().is_some_and(|e| e == extension)
                && entry.file_name().to_string_lossy().starts_with(prefix)
            {
                if !entry.file_type()?.is_file() || artifact.is_some() {
                    return Err(invalid());
                }
                artifact = Some(path);
            }
        }
        files.push(artifact.ok_or_else(invalid)?);
    }
    Ok(files)
}

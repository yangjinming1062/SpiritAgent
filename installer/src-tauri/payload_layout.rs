use std::fs;
use std::io::{Error, ErrorKind, Result};
use std::path::{Path, PathBuf};

/// 构建和安装按同一规则选择完整载荷，只收录其普通文件。
pub fn files(src: &Path, desktop_ext: &str) -> Result<Vec<PathBuf>> {
    fn collect(path: &Path, files: &mut Vec<PathBuf>) -> std::io::Result<()> {
        let kind = path.symlink_metadata()?.file_type();
        if kind.is_dir() {
            for entry in fs::read_dir(path)? {
                collect(&entry?.path(), files)?;
            }
        } else if kind.is_file() {
            files.push(path.to_path_buf());
        }
        Ok(())
    }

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
    for dir in ["runner", "client", "skills"] {
        let root = src.join(dir);
        let start = files.len();
        collect(&root, &mut files)?;
        let mut entries = files[start..].iter();
        let valid = match dir {
            "runner" => {
                entries
                    .filter(|p| {
                        p.parent() == Some(root.as_path())
                            && p.extension().is_some_and(|e| e == "whl")
                            && p.file_name()
                                .and_then(|n| n.to_str())
                                .is_some_and(|n| n.starts_with("spirit_agent-"))
                    })
                    .count()
                    == 1
            }
            "client" => {
                entries
                    .filter(|p| {
                        p.parent() == Some(root.as_path())
                            && p.extension().is_some_and(|e| e == desktop_ext)
                    })
                    .count()
                    == 1
            }
            _ => entries.any(|p| p.file_name().is_some_and(|n| n == "SKILL.md")),
        };
        if !valid {
            return Err(Error::new(
                ErrorKind::InvalidData,
                format!(
                    "incomplete or ambiguous installer payload: {}",
                    root.display()
                ),
            ));
        }
    }

    files.sort_unstable();
    Ok(files)
}

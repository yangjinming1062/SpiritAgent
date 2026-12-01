//! 安装流程持有专属解压目录，脚本退出后释放整份载荷。

use std::io::Cursor;

use anyhow::{Context, Result};
use tempfile::TempDir;

const PAYLOAD_ZIP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/payload.zip"));

pub fn extract() -> Result<TempDir> {
    let root = tempfile::Builder::new().prefix("spiritagent-setup-").tempdir()?;
    let mut archive = zip::ZipArchive::new(Cursor::new(PAYLOAD_ZIP)).context("open embedded payload zip")?;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index)?;
        let relative = entry.enclosed_name().context("unsafe embedded payload path")?;
        let path = root.path().join(relative);
        if entry.is_dir() {
            std::fs::create_dir_all(&path)?;
        } else {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut file = std::fs::File::create(&path)?;
            std::io::copy(&mut entry, &mut file)
                .with_context(|| format!("extract payload file to {}", path.display()))?;
        }
    }
    Ok(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_zip_is_non_empty() {
        assert!(
            !PAYLOAD_ZIP.is_empty(),
            "embedded payload zip is empty — build.rs likely failed to package ../payload/"
        );
    }

    #[test]
    fn payload_zip_parses() {
        let cursor = std::io::Cursor::new(PAYLOAD_ZIP);
        let mut archive = zip::ZipArchive::new(cursor).expect("zip should parse");
        // 安装脚本、桌面安装包与包含入口的 Runner wheel 必须同时随载荷交付。
        let names: Vec<String> = (0..archive.len())
            .map(|i| archive.by_index(i).unwrap().name().to_string())
            .collect();
        assert!(
            names.iter().any(|n| n.ends_with("install.ps1")),
            "expected install.ps1 in payload zip, got {names:?}"
        );
        assert!(
            names.iter().any(|n| n.ends_with("install.sh")),
            "expected install.sh in payload zip"
        );
        assert!(
            names
                .iter()
                .any(|n| n.contains("runner/spirit_agent-") && n.ends_with(".whl")),
            "expected runner wheel in payload zip"
        );
        let desktop_extension = if cfg!(target_os = "windows") { ".exe" } else { ".dmg" };
        assert!(
            names
                .iter()
                .any(|n| n.starts_with("client/") && n.ends_with(desktop_extension)),
            "expected desktop installer in payload zip"
        );
    }
}

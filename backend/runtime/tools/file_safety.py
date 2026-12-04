import ntpath
import posixpath
import re
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath

_CONTROL_FILES = ("auth.json", "auth.lock", "desktop-settings.json", ".env")
_PROJECT_ENV_FILES = {
    ".env",
    ".env.local",
    ".env.development",
    ".env.production",
    ".env.test",
    ".env.staging",
    ".envrc",
}

_HOME_WRITE_FILES = (
    # 单列的 SSH 文件也可能是指向目录外的链接。
    ".ssh/authorized_keys",
    ".ssh/id_rsa",
    ".ssh/id_ed25519",
    ".ssh/config",
    ".bashrc",
    ".zshrc",
    ".profile",
    ".bash_profile",
    ".zprofile",
    ".netrc",
    ".pgpass",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
)
_HOME_WRITE_DIRS = (".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".config/gh", ".config/gcloud")
_SYSTEM_WRITE_FILES = ("/etc/sudoers", "/etc/passwd", "/etc/shadow")
_SYSTEM_WRITE_DIRS = ("/etc/sudoers.d", "/etc/systemd")


def _target_and_home(path: str) -> tuple[PurePath, PurePath | None]:
    if path.startswith("~"):
        # 用户名由设备解析；后端只比较该用户目录内的路径片段。
        home_name = re.split(r"[/\\]", path, maxsplit=1)[0]
        if "\\" in path:
            return PureWindowsPath(ntpath.normpath(path)), PureWindowsPath(home_name)
        if home_name != "~":
            return PurePosixPath(posixpath.normpath(path)), PurePosixPath(home_name)
    # Backend 在 POSIX 运行。Windows 盘符路径使用设备的路径语义，链接由 Runner 在本机解析。
    if re.match(r"^[A-Za-z]:[\\/]", path):
        target = PureWindowsPath(ntpath.normpath(path))
        parts = target.parts
        home = (
            PureWindowsPath(*parts[:3])
            if len(parts) >= 3 and parts[1].lower() in {"users", "documents and settings"}
            else None
        )
        return target, home
    return Path(path).expanduser().resolve(), Path.home()


def _rule_path(path: PurePath) -> PurePath:
    return path.resolve() if isinstance(path, Path) else path


def _credential_error(target: PurePath, home: PurePath) -> str | None:
    root = home / ".spiritagent"
    if target.is_relative_to(_rule_path(root / "pairing")):
        return "Blocked: cannot access the SpiritAgent pairing directory."
    for name in _CONTROL_FILES:
        if target == _rule_path(root / name):
            return f"Blocked: cannot access SpiritAgent credential file ({name})."
    return None


def _write_denied(target: PurePath, home: PurePath) -> bool:
    if any(target == _rule_path(home / name) for name in _HOME_WRITE_FILES):
        return True
    if any(target.is_relative_to(_rule_path(home / name)) for name in _HOME_WRITE_DIRS):
        return True
    return isinstance(target, Path) and (
        any(target == _rule_path(Path(name)) for name in _SYSTEM_WRITE_FILES)
        or any(target.is_relative_to(_rule_path(Path(name))) for name in _SYSTEM_WRITE_DIRS)
    )


def file_access_error(path: str, *, write: bool) -> tuple[str, str] | None:
    """派发前按目标路径判断读写准入，返回供工具结果使用的错误码和原因。"""
    code = "write_denied" if write else "read_denied"
    try:
        if "\x00" in path:
            raise ValueError("embedded null byte")
        target, home = _target_and_home(path)
    except (OSError, ValueError, RuntimeError):
        return code, "Blocked: invalid file path."

    if home is not None:
        if credential := _credential_error(target, home):
            return code, credential
        if write and _write_denied(target, home):
            return "write_denied", f"Blocked: cannot write to protected path ({path})."
    if (name := target.name.lower()) in _PROJECT_ENV_FILES:
        return (
            "read_denied",
            f"Blocked: cannot read project-local environment file ({name}). Use a redacted substitute (e.g. .env.example) when working with config.",
        )
    return None

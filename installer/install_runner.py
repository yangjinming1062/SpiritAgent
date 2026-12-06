"""在桌面包替换前准备其专用的 Runner 环境。"""

import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path


def python_in(env: Path) -> Path:
    return env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def healthy(env: Path) -> bool:
    try:
        return (
            subprocess.run(
                [str(python_in(env)), "-I", "-m", "spirit_agent_runner", "--check"], timeout=30, check=False
            ).returncode
            == 0
        )
    except (OSError, subprocess.TimeoutExpired):
        return False


def prepare(wheel: Path, target: Path, uv: str) -> None:
    if target.is_dir() and healthy(target):
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".prepare-", dir=target.parent) as directory:
        staged = Path(directory) / "venv"
        subprocess.run([uv, "venv", "--relocatable", "--python", sys.executable, str(staged)], check=True)
        requirements = staged.parent / "requirements.lock.txt"
        with zipfile.ZipFile(wheel) as archive:
            requirements.write_bytes(archive.read("spirit_agent_runner/requirements.lock.txt"))
        install = [
            uv, "pip", "install", "--python", str(python_in(staged)), "--require-hashes", "-r", str(requirements)
        ]
        if subprocess.run(install, check=False).returncode:
            index = (
                os.getenv("SPIRITAGENT_PYPI_INDEX_URL")
                or os.getenv("PIP_INDEX_URL")
                or "https://mirrors.aliyun.com/pypi/simple/"
            )
            subprocess.run([*install, "--index-url", index], check=True)
        subprocess.run([uv, "pip", "install", "--python", str(python_in(staged)), "--no-deps", str(wheel)], check=True)
        if not healthy(staged):
            raise RuntimeError("Runner health check failed")
        if not target.exists():
            staged.rename(target)
            return
        # 替换同一 wheel 的损坏环境，改名失败时留下原路径以便重试。
        backup = Path(directory) / "damaged"
        target.rename(backup)
        try:
            staged.rename(target)
        except OSError:
            backup.rename(target)
            raise


def retire_unused(current: Path) -> None:
    # 留住上次成功启用的环境，已经打开的桌面进程仍可重启自己的 Runner。
    (current / ".installed").touch()
    others = [p for p in current.parent.iterdir() if p != current and p.is_dir() and not p.is_symlink()]
    previous = max(
        (p for p in others if re.fullmatch("[0-9a-f]{64}", p.name) and (p / ".installed").is_file()),
        key=lambda p: (p / ".installed").stat().st_mtime_ns,
        default=None,
    )
    for path in others:
        if path != previous and (re.fullmatch("[0-9a-f]{64}", path.name) or path.name.startswith(".prepare-")):
            try:
                shutil.rmtree(path)
            except OSError as error:
                print(f"Runner environment cleanup deferred: {path} ({error})", file=sys.stderr)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wheel_dir", type=Path)
    parser.add_argument("home", type=Path)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--prepare", metavar="UV")
    action.add_argument("--verify", type=Path, metavar="RESOURCES")
    action.add_argument("--finalize", type=Path, metavar="RESOURCES")
    args = parser.parse_args()
    wheels = list(args.wheel_dir.glob("spirit_agent-*.whl"))
    if len(wheels) != 1:
        raise ValueError(f"Expected one Runner wheel in {args.wheel_dir}")
    wheel = wheels[0]
    with wheel.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    target = args.home / "runner" / "envs" / digest
    if args.prepare:
        prepare(wheel, target, args.prepare)
        return
    marker = (args.verify or args.finalize) / "runner-wheel.sha256"
    if marker.read_text().strip() != digest or not python_in(target).is_file():
        raise RuntimeError("Desktop package and prepared Runner environment do not match")
    if args.finalize:
        retire_unused(target)


if __name__ == "__main__":
    main()

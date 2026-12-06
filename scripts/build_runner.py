"""构建可复现的 Runner wheel，供桌面打包和安装器使用。"""

import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

LOCK_MEMBER = "spirit_agent_runner/requirements.lock.txt"


def locked_requirements(runner: Path) -> bytes:
    return subprocess.check_output(
        ["uv", "export", "--locked", "--no-dev", "--no-emit-project", "--no-header", "--no-annotate"],
        cwd=runner,
    )


def runner_wheel(root: Path) -> Path:
    runner = root / "runner"
    with (runner / "pyproject.toml").open("rb") as manifest:
        version = tomllib.load(manifest)["project"]["version"]
    wheels = list((runner / "dist").glob(f"spirit_agent-{version}-*.whl"))
    if len(wheels) != 1:
        raise RuntimeError(f"Expected one Runner wheel for {version}, found {wheels}")
    return wheels[0]


def build_runner(root: Path) -> Path:
    runner = root / "runner"
    # setuptools 会复用 build/lib。干净的源码与固定 ZIP 时间戳使相同输入得到相同的安装路径。
    with tempfile.TemporaryDirectory(prefix="spiritagent-runner-build-") as tmp:
        source = Path(tmp)
        shutil.copy2(runner / "pyproject.toml", source)
        shutil.copytree(
            runner / "spirit_agent_runner", source / "spirit_agent_runner", ignore=shutil.ignore_patterns("__pycache__")
        )
        (source / LOCK_MEMBER).write_bytes(locked_requirements(runner))
        subprocess.run(
            ["uv", "build", "--wheel", "--out-dir", str(runner / "dist")],
            cwd=source,
            env={**os.environ, "SOURCE_DATE_EPOCH": "315532800"},
            stdout=sys.stderr,
            check=True,
        )
    return runner_wheel(root)


if __name__ == "__main__":
    print(build_runner(Path(__file__).resolve().parents[1]))

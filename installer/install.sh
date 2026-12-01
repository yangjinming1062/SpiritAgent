#!/usr/bin/env bash
# SpiritAgent 安装脚本（macOS/bash）。协议：-Manifest 输出阶段列表；-Stage NAME 执行单阶段。payload 经 SPIRITAGENT_BUNDLED_* 传入。

set -euo pipefail
shopt -s nullglob

PROTOCOL_VERSION=2
PYTHON_VERSION="3.13"

if [[ "$(uname -s)" == "Darwin" ]]; then
  DEFAULT_SPIRITAGENT_HOME="$HOME/Library/Application Support/SpiritAgent"
else
  DEFAULT_SPIRITAGENT_HOME="$HOME/.spiritagent"
fi

SPIRITAGENT_HOME="${SPIRITAGENT_HOME:-$DEFAULT_SPIRITAGENT_HOME}"
BUNDLED_RUNNER_DIR="${SPIRITAGENT_BUNDLED_RUNNER_DIR:-}"
BUNDLED_DESKTOP_DIR="${SPIRITAGENT_BUNDLED_DESKTOP_DIR:-}"
BUNDLED_SKILLS_DIR="${SPIRITAGENT_BUNDLED_SKILLS_DIR:-}"
DESKTOP_FORMAT="${SPIRITAGENT_INSTALLER_FORMAT:-dmg}"
UV_CMD="${UV_CMD:-}"

emit_manifest() {
  printf '__SPIRITAGENT_MANIFEST__:{"protocol_version": %s, "stages": [{"name": "welcome", "title": "准备安装"}, {"name": "install-python", "title": "准备运行环境"}, {"name": "unpack-runner", "title": "安装电脑助手"}, {"name": "unpack-desktop", "title": "安装唤生应用"}, {"name": "install-skills", "title": "准备常用功能"}, {"name": "finalize", "title": "完成安装设置"}]}\n' "$PROTOCOL_VERSION"
}

install_uv() {
  local managed_uv="$SPIRITAGENT_HOME/bin/uv"
  [[ -f "$managed_uv" ]] && { UV_CMD="$managed_uv"; return 0; }

  mkdir -p "$SPIRITAGENT_HOME/bin"
  if command -v curl >/dev/null 2>&1; then
    curl -LsSf https://astral.sh/uv/install.sh | UV_INSTALL_DIR="$SPIRITAGENT_HOME/bin" sh 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- https://astral.sh/uv/install.sh | UV_INSTALL_DIR="$SPIRITAGENT_HOME/bin" sh 2>/dev/null
  else
    return 1
  fi

  [[ -f "$managed_uv" ]] && UV_CMD="$managed_uv"
}

install_officecli() {
  command -v officecli >/dev/null 2>&1 && return 0
  local managed_officecli="$SPIRITAGENT_HOME/bin/officecli"
  [[ -f "$managed_officecli" ]] && return 0

  mkdir -p "$SPIRITAGENT_HOME/bin"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL https://d.officecli.ai/install.sh | bash 2>/dev/null || true
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- https://d.officecli.ai/install.sh | bash 2>/dev/null || true
  fi

  if [[ -f "$HOME/.local/bin/officecli" && ! -f "$managed_officecli" ]]; then
    cp "$HOME/.local/bin/officecli" "$managed_officecli" 2>/dev/null || true
  fi
}

test_python() {
  if [[ -z "$UV_CMD" ]] && ! install_uv; then
    return 1
  fi

  local ver found
  for ver in "$PYTHON_VERSION" "3.14"; do
    found=$("$UV_CMD" python find "$ver" 2>/dev/null || true)
    if [[ -n "$found" ]]; then
      PYTHON_VERSION="$ver"
      return 0
    fi
  done

  # 冷缓存：安装首选版本后只再查该版本
  "$UV_CMD" python install "$PYTHON_VERSION" 2>/dev/null || true
  found=$("$UV_CMD" python find "$PYTHON_VERSION" 2>/dev/null || true)
  [[ -n "$found" ]]
}

# 阶段 1：welcome
stage_welcome() {
  rm -f "$SPIRITAGENT_HOME/.spiritagent-bootstrap-complete"
  mkdir -p "$SPIRITAGENT_HOME/bin" "$SPIRITAGENT_HOME/skills" "$SPIRITAGENT_HOME/logs"
  if [[ ! -w "$SPIRITAGENT_HOME" ]]; then
    echo "SPIRITAGENT_HOME not writable: $SPIRITAGENT_HOME" >&2
    return 1
  fi
}

# 阶段 2：安装 Python
stage_install_python() {
  if ! test_python; then
    echo "Python $PYTHON_VERSION is required but could not be installed. Install Python manually from https://www.python.org/downloads/ and re-run." >&2
    return 1
  fi
}

# 阶段 3：解包运行器
stage_unpack_runner() {
  # 每阶段独立进程，须重新推导 uv 与 Python 版本（可能落在 3.14 回退）
  if ! test_python; then
    echo "Python runtime not available (uv or Python missing)" >&2
    return 1
  fi

  if [[ -z "$BUNDLED_RUNNER_DIR" ]]; then
    echo "SPIRITAGENT_BUNDLED_RUNNER_DIR is required" >&2
    return 1
  fi
  if [[ ! -d "$BUNDLED_RUNNER_DIR" ]]; then
    echo "bundled runner dir not found: $BUNDLED_RUNNER_DIR" >&2
    return 1
  fi

  local wheel
  wheel=("$BUNDLED_RUNNER_DIR"/spirit_agent-*.whl)
  if [[ ${#wheel[@]} -ne 1 || ! -f "${wheel[0]}" ]]; then
    echo "expected one runner wheel in $BUNDLED_RUNNER_DIR" >&2
    return 1
  fi
  wheel="${wheel[0]}"

  local runner_dir="$SPIRITAGENT_HOME/runner"
  mkdir -p "$runner_dir"

  # --clear 重建 venv，缺省遇已存在目录会报错并留下损坏环境
  "$UV_CMD" venv "$runner_dir/.venv" --python "$PYTHON_VERSION" --clear 2>/dev/null || {
    echo "uv venv failed" >&2
    return 1
  }

  # 安装 wheel；PyPI 不稳时回退镜像（SPIRITAGENT_PYPI_INDEX_URL / PIP_INDEX_URL，缺省阿里云）
  if ! "$UV_CMD" pip install --python "$runner_dir/.venv/bin/python" "$wheel" 2>/dev/null; then
    local index_url="${SPIRITAGENT_PYPI_INDEX_URL:-${PIP_INDEX_URL:-https://mirrors.aliyun.com/pypi/simple/}}"
    if ! "$UV_CMD" pip install --python "$runner_dir/.venv/bin/python" \
        --index-url "$index_url" \
        "$wheel" 2>/dev/null; then
      echo "uv pip install failed (PyPI + fallback mirror)" >&2
      return 1
    fi
  fi

  if ! "$runner_dir/.venv/bin/python" -I -m spirit_agent_runner --check; then
    echo "runner health check failed" >&2
    return 1
  fi

}

install_desktop_bundle() {
  "$SPIRITAGENT_HOME/runner/.venv/bin/python" -I - "$1" "$2" <<'PY'
import ctypes
import errno
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

source, target = map(Path, sys.argv[1:])
parent_stage = os.environ.get("SPIRITAGENT_DESKTOP_STAGE_DIR")
directory = Path(parent_stage) if parent_stage else Path(tempfile.mkdtemp(prefix=".SpiritAgent-", dir=target.parent))
try:
    staged = directory / target.name
    if os.path.lexists(staged):
        raise FileExistsError(staged)
    subprocess.run(["/usr/bin/ditto", source, staged], check=True)
    contents = staged / "Contents"
    with (contents / "Info.plist").open("rb") as info:
        bundle = plistlib.load(info)
    if bundle.get("CFBundleIdentifier") != "io.spiritagent.agent" or bundle.get("CFBundleExecutable") != "SpiritAgent":
        raise RuntimeError("Unexpected SpiritAgent application identity")
    executable = contents / "MacOS/SpiritAgent"
    if not executable.is_file() or not os.access(executable, os.X_OK):
        raise RuntimeError("The staged SpiritAgent app is missing its executable")
    for relative in (
        "Resources/app.asar",
        "Resources/desktop_macos.node",
        "Frameworks/Electron Framework.framework/Electron Framework",
    ):
        path = contents / relative
        if not path.is_file() or not path.stat().st_size:
            raise RuntimeError(f"The staged SpiritAgent app is missing {relative}")
    subprocess.run(["/usr/bin/xattr", "-cr", staged], stderr=subprocess.DEVNULL, check=False)
    # 同卷交换后旧包位于暂存目录，其删除权限不影响已就位的新包。
    swap = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True).renamex_np
    swap.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    if swap(os.fsencode(staged), os.fsencode(target), 0x00000002) != 0:  # RENAME_SWAP
        error = ctypes.get_errno()
        if error != errno.ENOENT:
            raise OSError(error, os.strerror(error), target)
        os.rename(staged, target)
finally:
    if not parent_stage:
        try:
            shutil.rmtree(directory)
        except OSError as error:
            print(f"安装暂存目录未能清理，请在 Finder 中检查并移到废纸篓：{directory} ({error})", file=sys.stderr)
PY
}

# 阶段 4：解包桌面端
stage_unpack_desktop() (
  if [[ -z "$BUNDLED_DESKTOP_DIR" ]]; then
    echo "SPIRITAGENT_BUNDLED_DESKTOP_DIR is required" >&2
    return 1
  fi
  if [[ ! -d "$BUNDLED_DESKTOP_DIR" ]]; then
    echo "bundled desktop dir not found: $BUNDLED_DESKTOP_DIR" >&2
    return 1
  fi

  if [[ "$DESKTOP_FORMAT" != "dmg" ]]; then
    echo "desktop format '$DESKTOP_FORMAT' is not supported on this platform (use install.ps1 on Windows)" >&2
    return 1
  fi

  local artifact
  artifact=("$BUNDLED_DESKTOP_DIR"/*.dmg)
  if [[ ${#artifact[@]} -ne 1 || ! -f "${artifact[0]}" ]]; then
    echo "no desktop artifact found in $BUNDLED_DESKTOP_DIR (format=$DESKTOP_FORMAT)" >&2
    return 1
  fi
  artifact="${artifact[0]}"

  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "dmg format requires macOS host" >&2
    return 1
  fi

  # 挂载 DMG，拷 SpiritAgent.app 到 /Applications，卸载并清 xattr
  local mount_point
  mount_point=$(mktemp -d "${TMPDIR:-/tmp}/spiritagent-dmg.XXXXXX")
  if ! hdiutil attach -nobrowse -readonly -mountpoint "$mount_point" "$artifact"; then
    rmdir "$mount_point" || true
    echo "failed to mount $artifact" >&2
    return 1
  fi
  trap 'hdiutil detach "$mount_point" || true; rmdir "$mount_point" 2>/dev/null || true' EXIT
  if [[ ! -d "$mount_point/SpiritAgent.app" ]]; then
    echo "SpiritAgent.app not found in DMG $artifact" >&2
    return 1
  fi
  install_desktop_bundle "$mount_point/SpiritAgent.app" /Applications/SpiritAgent.app
)

# 阶段 5：安装技能
stage_install_skills() {
  if [[ -z "$BUNDLED_SKILLS_DIR" ]]; then
    echo "SPIRITAGENT_BUNDLED_SKILLS_DIR is required" >&2
    return 1
  fi
  if [[ ! -d "$BUNDLED_SKILLS_DIR" ]]; then
    echo "bundled skills dir not found: $BUNDLED_SKILLS_DIR" >&2
    return 1
  fi

  if [[ -f "$SPIRITAGENT_HOME/.no-bundled-skills" ]]; then
    return 0
  fi

  # 不加 --delete，保留用户自装 skills
  mkdir -p "$SPIRITAGENT_HOME/skills"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a "$BUNDLED_SKILLS_DIR/" "$SPIRITAGENT_HOME/skills/"
  else
    cp -R "$BUNDLED_SKILLS_DIR/." "$SPIRITAGENT_HOME/skills/"
  fi

  # OfficeCLI 尽力安装
  install_officecli || true
}

# 阶段 6：收尾
stage_finalize() {
  : > "$SPIRITAGENT_HOME/.spiritagent-bootstrap-complete"
}

if [[ $# -eq 1 && "$1" == "-Manifest" ]]; then
  emit_manifest
  exit 0
fi
if [[ $# -ne 2 || "$1" != "-Stage" ]]; then
  echo "usage: install.sh -Manifest | -Stage NAME" >&2
  exit 2
fi

case "$2" in
  welcome)         stage_welcome ;;
  install-python)  stage_install_python ;;
  unpack-runner)   stage_unpack_runner ;;
  unpack-desktop)  stage_unpack_desktop ;;
  install-skills)  stage_install_skills ;;
  finalize)        stage_finalize ;;
  *)               echo "unknown stage: $2" >&2; exit 1 ;;
esac

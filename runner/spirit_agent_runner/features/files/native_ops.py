import fnmatch
import os
import re
import shlex
import shutil
import stat
import subprocess
import unicodedata
from collections.abc import Callable, Iterable, Iterator
from pathlib import Path
from typing import BinaryIO

from spirit_agent_runner.contracts.config import load_config
from spirit_agent_runner.contracts.output import get_max_line_length
from spirit_agent_runner.features.files.binary_extensions import has_binary_extension
from spirit_agent_runner.features.files.formatting import (
    _not_utf8_error,
    _strip_bom,
    build_read_result,
    is_binary_content,
    match_existing_format,
    rank_similar_names,
    too_large_to_edit_error,
)
from spirit_agent_runner.features.files.linting import LINTERS_INPROC
from spirit_agent_runner.features.files.models import (
    BINARY_FILE_ERROR,
    DEFAULT_READ_LIMIT,
    MAX_EDIT_BYTES,
    MAX_MATCH_CONTENT,
    ExecuteResult,
    ListResult,
    ReadResult,
    SearchMatch,
    SearchResult,
    WriteResult,
)
from spirit_agent_runner.features.files.operations import FileOperations
from spirit_agent_runner.infrastructure.constants import CREATE_NO_WINDOW, IS_MACOS, IS_WINDOWS
from spirit_agent_runner.infrastructure.file_io import atomic_replace
from spirit_agent_runner.infrastructure.file_safety import is_write_denied
from spirit_agent_runner.infrastructure.path_helpers import msys_to_windows_path

# 搜索读文件数上限，防大目录阻塞。
_MAX_SEARCH_FILES = 1000
_DARWIN_PC_CASE_SENSITIVE = 11  # macOS sys/unistd.h；Python 的 pathconf_names 未包含此项。


def _glob_match(rel_posix: str, pattern: str) -> bool:
    """模式不含 ``/`` 时只匹配文件名；含 ``/`` 时匹配相对路径，``**/`` 前缀也可匹配零层目录。"""
    if "/" not in pattern:
        return fnmatch.fnmatch(rel_posix.rsplit("/", 1)[-1], pattern)
    return fnmatch.fnmatch(rel_posix, pattern) or (
        pattern.startswith("**/") and fnmatch.fnmatch(rel_posix, pattern[3:])
    )


def _iter_files(root: Path, is_directory: bool, on_error: Callable[[OSError], None]) -> Iterator[tuple[str, str]]:
    if not is_directory:
        yield str(root), root.name
        return
    prefix = len(os.path.join(root, ""))
    for dirpath, dirnames, filenames in os.walk(root, onerror=on_error):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        parent = dirpath[prefix:].replace(os.sep, "/")
        relative_prefix = parent + "/" if parent else ""
        for name in sorted(filenames):
            if not name.startswith("."):
                yield os.path.join(dirpath, name), relative_prefix + name


def _read_line_page(stream: BinaryIO, offset: int, limit: int) -> tuple[str, int]:
    """按块统计通用换行符，只保留页面内每行可展示的 UTF-8 前缀。"""
    end = offset + limit - 1
    max_bytes = 4 * (get_max_line_length() + 2)  # 给 BOM 及一个超限字符留空间。
    lines: list[bytes] = []
    prefix = bytearray()
    complete = 0
    last = b""
    carry = b""
    while chunk := stream.read(256 * 1024):
        data = carry + chunk
        carry = b""
        if data.endswith(b"\r"):
            data, carry = data[:-1], b"\r"
        if b"\r" in data:
            data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        if not data:
            continue
        last = data[-1:]
        count = data.count(b"\n")
        if complete < end and complete + count + 1 >= offset:
            parts = data.split(b"\n")
            first = max(0, offset - complete - 1)
            stop = min(count + 1, end - complete)
            for index in range(first, stop):
                prefix.extend(parts[index][: max_bytes - len(prefix)])
                if index < count:
                    lines.append(bytes(prefix))
                    prefix.clear()
        complete += count
    if carry or (last and last != b"\n"):
        complete += 1
        if offset <= complete <= end:
            lines.append(bytes(prefix))
    text = b"\n".join(lines).decode("utf-8", errors="replace")
    if lines and (complete > end or carry or last == b"\n"):
        text += "\n"
    return text, complete


def _match_content(lines: list[str], i: int, context: int) -> str:
    if context <= 0:
        return lines[i][:MAX_MATCH_CONTENT]
    start, end = max(0, i - context), min(len(lines), i + context + 1)
    return "\n".join(f"{j + 1}{':' if j == i else '-'}{lines[j][:MAX_MATCH_CONTENT]}" for j in range(start, end))


class NativeFileOperations(FileOperations):
    """本地环境：用 Python 原生 I/O 操作宿主机文件，相对路径按终端当前目录解析。"""

    def resolve_path(self, path: str, *, follow_symlinks: bool = True) -> Path:
        """解析为宿主绝对路径；follow_symlinks=False 时只解析父目录。"""
        p = Path(msys_to_windows_path(path)).expanduser()
        if not p.is_absolute():
            p = Path(self.env.cwd) / p
        return p.resolve() if follow_symlinks else p.parent.resolve() / p.name

    def _not_found(self, p: Path, path: str) -> ReadResult:
        try:
            names = os.listdir(p.parent)
        except OSError:
            names = []
        similar = [str(p.parent / n) for n in rank_similar_names(names, p.name)]
        return ReadResult(error=f"File not found: {path}", similar_files=similar)

    def read_file(self, path: str, offset: int = 1, limit: int = DEFAULT_READ_LIMIT) -> ReadResult:
        p = self.resolve_path(path)
        if not p.exists():
            return self._not_found(p, path)
        if p.is_dir():
            return ReadResult(error=f"Path is a directory: '{path}'. Use list_directory instead.")
        # 非普通文件可能永久阻塞。
        if not p.is_file():
            return ReadResult(error=f"Not a regular file: '{path}'.")
        try:
            with p.open("rb") as f:
                file_size = os.fstat(f.fileno()).st_size
                sample = f.read(1000)
                if is_binary_content(str(p), sample.decode("utf-8", errors="replace")):
                    return ReadResult(is_binary=True, file_size=file_size, error=BINARY_FILE_ERROR)
                f.seek(0)
                content, total_lines = _read_line_page(f, offset, limit)
        except OSError as e:
            return ReadResult(error=f"Error reading file: {e}")
        return build_read_result(content, offset, limit, total_lines, file_size)

    def read_file_raw(self, path: str) -> ReadResult:
        p = self.resolve_path(path)
        if not p.is_file():
            return ReadResult(error=f"Not a regular file: '{path}'.") if p.exists() else self._not_found(p, path)
        try:
            if (size := p.stat().st_size) > MAX_EDIT_BYTES:
                return ReadResult(file_size=size, error=too_large_to_edit_error(path, size))
            data = p.read_bytes()
        except OSError as e:
            return ReadResult(error=f"Failed to read file: {e}")
        if is_binary_content(str(p), data[:1000].decode("utf-8", errors="replace")):
            return ReadResult(is_binary=True, error=BINARY_FILE_ERROR)
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            return ReadResult(error=_not_utf8_error(path))
        content, _ = _strip_bom(text)
        return ReadResult(content=content, file_size=len(data))

    def write_file(self, path: str, content: str) -> WriteResult:
        p = self.resolve_path(path)
        if is_write_denied(str(p), config=load_config()):
            return WriteResult(error=f"Write denied: '{path}' is a protected system/credential file.")
        if p.is_dir():
            return WriteResult(error=f"Path is a directory: '{path}'. Use a file path, not a directory.")
        pre_content: str | None = None
        existing: str | None = None
        if p.is_file():
            # 语法检查需完整写前内容；其余只取开头判换行/BOM，按字节解码保留 CRLF。
            try:
                full = p.suffix.lower() in LINTERS_INPROC and p.stat().st_size <= MAX_EDIT_BYTES
                with p.open("rb") as f:
                    existing = (f.read() if full else f.read(4096)).decode("utf-8", errors="replace")
                pre_content = existing if full else None
            except OSError:
                # 读不到原文件则无法沿用格式。
                existing = None
        content = match_existing_format(content, existing)
        dirs_created = not p.parent.exists()
        try:
            atomic_replace(str(p), content)
        except (OSError, UnicodeEncodeError) as e:
            return WriteResult(error=f"Failed to write file: {e}")
        lint_result = self._check_lint_delta(str(p), pre_content, content)
        return WriteResult(
            bytes_written=len(content.encode("utf-8")), dirs_created=dirs_created, lint=lint_result.to_dict()
        )

    def exists(self, path: str) -> bool:
        return os.path.lexists(self.resolve_path(path, follow_symlinks=False))

    def patch_path_keys(self, paths: Iterable[str]) -> dict[str, str]:
        return {path: self._patch_path_key(path) for path in paths}

    def _patch_path_key(self, path: str) -> str:
        resolved = self.resolve_path(path, follow_symlinks=False)
        if IS_MACOS:
            for parent in resolved.parents:
                try:
                    case_sensitive = os.pathconf(parent, _DARWIN_PC_CASE_SENSITIVE)
                except (FileNotFoundError, NotADirectoryError):
                    continue
                if case_sensitive == 0:
                    return unicodedata.normalize("NFD", str(resolved)).casefold()
                break
        return os.path.normcase(resolved)

    def read_link(self, path: str) -> str | None:
        resolved = self.resolve_path(path, follow_symlinks=False)
        return os.readlink(resolved) if resolved.is_symlink() or resolved.is_junction() else None

    def delete_file(self, path: str) -> WriteResult:
        p = self.resolve_path(path, follow_symlinks=False)
        if is_write_denied(str(p), config=load_config()):
            return WriteResult(error=f"Delete denied: {path} is a protected path")
        if not os.path.lexists(p):
            return WriteResult(error=f"File not found: {path}")
        if p.is_dir() and not p.is_symlink():
            return WriteResult(error=f"Path is a directory: {path}")
        try:
            p.unlink()
        except OSError as e:
            return WriteResult(error=f"Failed to delete file: {e}")
        return WriteResult()

    def move_file(self, src: str, dst: str) -> WriteResult:
        p_src = self.resolve_path(src, follow_symlinks=False)
        p_dst = self.resolve_path(dst, follow_symlinks=False)
        for p in (p_src, p_dst):
            if is_write_denied(str(p), config=load_config()):
                return WriteResult(error=f"Move denied: {p} is a protected path")
        if not os.path.lexists(p_src):
            return WriteResult(error=f"Source not found: {src}")
        try:
            p_dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(p_src, p_dst)
        except OSError as e:
            return WriteResult(error=f"Failed to move file: {e}")
        return WriteResult()

    def list_directory(self, path: str) -> ListResult:
        p = self.resolve_path(path)
        if not p.exists():
            return ListResult(error=f"Directory '{path}' not found.")
        if not p.is_dir():
            return ListResult(error=f"Path '{path}' is not a directory.")
        entries = []
        try:
            with os.scandir(p) as children:
                for child in children:
                    try:
                        st = child.stat()
                    except FileNotFoundError:
                        continue  # 悬空链接或条目已删除。
                    is_dir = stat.S_ISDIR(st.st_mode)
                    entries.append(
                        {
                            "name": child.name + ("/" if is_dir else ""),
                            "is_dir": is_dir,
                            "size": st.st_size,
                            "mtime": st.st_mtime,
                        }
                    )
        except OSError as error:
            return ListResult(error=f"Could not list the entire directory: {error}")
        return ListResult(entries=entries)

    def search(
        self,
        pattern: str,
        path: str = ".",
        target: str = "content",
        file_glob: str | None = None,
        limit: int = 50,
        offset: int = 0,
        output_mode: str = "content",
        context: int = 0,
    ) -> SearchResult:
        root = self.resolve_path(path)
        if not root.exists():
            return SearchResult(error=f"Path not found: {path}")
        is_directory = root.is_dir()
        unreadable = 0

        def on_error(_error: OSError) -> None:
            nonlocal unreadable
            unreadable += 1

        def skipped_unreadable() -> str:
            return f"Could not read {unreadable} search entries; results are incomplete."

        def shown(rel: str) -> str:
            # 路径前缀与 rg 一致，可直接 read_file。
            return os.path.join(path, os.path.normpath(rel)) if is_directory else path

        if target == "files":
            hits: list[tuple[float, str]] = []
            for p, rel in _iter_files(root, is_directory, on_error):
                if not _glob_match(rel, pattern):
                    continue
                try:
                    hits.append((os.stat(p).st_mtime, shown(rel)))
                except OSError as error:
                    on_error(error)
            hits.sort(reverse=True)
            return SearchResult(
                files=[f for _, f in hits[offset : offset + limit]],
                total_count=len(hits),
                truncated=len(hits) > offset + limit or bool(unreadable),
                hint=skipped_unreadable() if unreadable else None,
            )

        try:
            regex = re.compile(pattern)
        except re.error as e:
            return SearchResult(error=f"Invalid regex: {e}")
        literal = pattern.encode("ascii") if pattern and pattern.isascii() and re.escape(pattern) == pattern else None
        stop = offset + limit
        matches: list[SearchMatch] = []
        files: list[str] = []
        counts: dict[str, int] = {}
        seen = 0  # content 模式计匹配行，其他模式计命中文件
        scanned = 0
        skipped_large = 0
        notes = []
        for p, rel in _iter_files(root, is_directory, on_error):
            if seen > stop:
                break
            if (file_glob and not _glob_match(rel, file_glob)) or has_binary_extension(rel):
                continue
            if scanned >= _MAX_SEARCH_FILES:
                notes.append(
                    f"Stopped after scanning {_MAX_SEARCH_FILES} files, so results may be incomplete. "
                    "Narrow the search with path or file_glob."
                )
                break
            scanned += 1
            try:
                st = os.stat(p)
                if not stat.S_ISREG(st.st_mode):
                    continue
                if st.st_size > MAX_EDIT_BYTES:
                    skipped_large += 1
                    continue
                with open(p, "rb") as stream:
                    data = stream.read(MAX_EDIT_BYTES + 1)
            except OSError as error:
                on_error(error)
                continue
            if len(data) > MAX_EDIT_BYTES:
                skipped_large += 1
                continue
            if b"\x00" in data[:8192] or (literal is not None and literal not in data):
                continue
            lines = data.decode("utf-8", errors="replace").splitlines()
            line_hits = (i for i, line in enumerate(lines) if regex.search(line))
            if output_mode == "content":
                display_path = shown(rel)
                for i in line_hits:
                    if offset <= seen < stop:
                        matches.append(
                            SearchMatch(path=display_path, line_number=i + 1, content=_match_content(lines, i, context))
                        )
                    seen += 1
                    if seen > stop:
                        break
            elif next(line_hits, None) is not None:
                if offset <= seen < stop:
                    display_path = shown(rel)
                    if output_mode == "count":
                        counts[display_path] = 1 + sum(1 for _ in line_hits)
                    else:
                        files.append(display_path)
                seen += 1
        if unreadable:
            notes.append(skipped_unreadable())
        if skipped_large:
            notes.append(f"Skipped {skipped_large} file(s) larger than {MAX_EDIT_BYTES // (1024 * 1024)} MB.")
        truncated = seen > stop or bool(notes)
        hint = " ".join(notes) or None
        if output_mode == "files_only":
            return SearchResult(files=files, total_count=seen, truncated=truncated, hint=hint)
        if output_mode == "count":
            return SearchResult(counts=counts, total_count=sum(counts.values()), truncated=truncated, hint=hint)
        return SearchResult(matches=matches, total_count=seen, truncated=truncated, hint=hint)

    def _exec(self, command: str, timeout: int | None = None) -> ExecuteResult:
        try:
            result = subprocess.run(
                command,
                shell=True,
                cwd=self.env.cwd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout or 60,
                creationflags=CREATE_NO_WINDOW,
            )
        except subprocess.TimeoutExpired as e:
            # POSIX 超时异常载荷是 bytes。
            out = e.stdout if isinstance(e.stdout, str) else (e.stdout or b"").decode("utf-8", errors="replace")
            return ExecuteResult(stdout=out, exit_code=124)
        except OSError as e:
            return ExecuteResult(stdout=str(e), exit_code=1)
        return ExecuteResult(stdout=result.stdout, exit_code=result.returncode)

    def _has_command(self, cmd: str) -> bool:
        return shutil.which(cmd) is not None

    def _escape_shell_arg(self, arg: str) -> str:
        # Windows cmd.exe 必须双引号转义。
        return subprocess.list2cmdline([arg]) if IS_WINDOWS else shlex.quote(arg)

import re
from dataclasses import dataclass
from typing import Any

from spirit_agent_runner.features.files.formatting import (
    _restore_line_endings,
    _strip_bom,
    _to_lf,
    _unified_diff,
    match_existing_format,
)
from spirit_agent_runner.features.files.models import (
    Hunk,
    HunkLine,
    OperationType,
    PatchOperation,
    PatchResult,
    WriteResult,
)
from spirit_agent_runner.features.files.operations import FileOperations
from spirit_agent_runner.infrastructure.text_edits import format_no_match_hint, fuzzy_find_and_replace

_HUNK_HINT_RE = re.compile(r"@@\s*(.+?)\s*@@")


_HEADER_PATTERNS: tuple[tuple[re.Pattern, OperationType], ...] = (
    (re.compile(r"\*\*\*\s*Update\s+File:\s*(.+)"), OperationType.UPDATE),
    (re.compile(r"\*\*\*\s*Add\s+File:\s*(.+)"), OperationType.ADD),
    (re.compile(r"\*\*\*\s*Delete\s+File:\s*(.+)"), OperationType.DELETE),
    (re.compile(r"\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)"), OperationType.MOVE),
)


def _flush(op: PatchOperation | None, hunk: Hunk | None, sink: list[PatchOperation]) -> None:
    if not op:
        return
    if hunk and hunk.lines:
        op.hunks.append(hunk)
    sink.append(op)


def _hunk_text(hunk: Hunk, prefix_set: str) -> str:
    return "\n".join(line.content for line in hunk.lines if line.prefix in prefix_set)


def _add_hunk_line(hunk: Hunk, line: str) -> None:
    if line.startswith("\\"):
        return
    if line[0] in "+- ":
        hunk.lines.append(HunkLine(line[0], line[1:]))
    else:
        hunk.lines.append(HunkLine(" ", line))


def parse_v4a_patch(patch_content: str) -> tuple[list[PatchOperation], str | None]:
    lines = patch_content.replace("\r\n", "\n").split("\n")
    operations: list[PatchOperation] = []
    start_idx, end_idx = -1, len(lines)
    for i, line in enumerate(lines):
        if start_idx == -1 and ("*** Begin Patch" in line or "***Begin Patch" in line):
            start_idx = i
        elif "*** End Patch" in line or "***End Patch" in line:
            end_idx = i
            break
    current_op: PatchOperation | None = None
    current_hunk: Hunk | None = None
    i = start_idx + 1
    while i < end_idx:
        line = lines[i]
        matched_op: OperationType | None = None
        for pat, op_type in _HEADER_PATTERNS:
            if m := pat.match(line):
                _flush(current_op, current_hunk, operations)
                if op_type is OperationType.MOVE:
                    current_op = PatchOperation(
                        operation=op_type, file_path=m.group(1).strip(), new_path=m.group(2).strip()
                    )
                    _flush(current_op, None, operations)
                    current_op = current_hunk = None
                elif op_type is OperationType.ADD:
                    current_op = PatchOperation(operation=op_type, file_path=m.group(1).strip())
                    current_hunk = Hunk()
                elif op_type is OperationType.DELETE:
                    _flush(PatchOperation(operation=op_type, file_path=m.group(1).strip()), None, operations)
                    current_op = current_hunk = None
                else:
                    current_op = PatchOperation(operation=op_type, file_path=m.group(1).strip())
                    current_hunk = None
                matched_op = op_type
                break
        if matched_op is not None:
            i += 1
            continue
        if line.startswith("@@"):
            if current_op:
                if current_hunk and current_hunk.lines:
                    current_op.hunks.append(current_hunk)
                hint = _HUNK_HINT_RE.match(line)
                current_hunk = Hunk(context_hint=hint.group(1) if hint else None)
        elif current_op and line:
            if current_hunk is None:
                current_hunk = Hunk()
            _add_hunk_line(current_hunk, line)
        i += 1
    _flush(current_op, current_hunk, operations)
    if not operations:
        return operations, None
    errors = [
        msg
        for op in operations
        for msg in (
            "Operation with empty file path" if not op.file_path else "",
            f"UPDATE {op.file_path!r}: no hunks found" if op.operation is OperationType.UPDATE and not op.hunks else "",
            f"MOVE {op.file_path!r}: missing destination path (expected 'src -> dst')"
            if op.operation is OperationType.MOVE and not op.new_path
            else "",
        )
        if msg
    ]
    if errors:
        return [], "Parse error: " + "; ".join(errors)
    return operations, None


def _insert_at_hint(text: str, hint: str, insert: str) -> tuple[str, str | None]:
    """在 hint 所在行之后插入；返回 (新文本, 错误)，出错时原文不变。"""
    occurrences = text.count(hint)
    if occurrences == 0:
        return text, f"addition-only hunk context hint '{hint}' not found"
    if occurrences > 1:
        return text, (
            f"addition-only hunk context hint '{hint}' is ambiguous ({occurrences} occurrences) — "
            "provide a more unique hint"
        )
    eol = text.find("\n", text.find(hint))
    if eol == -1:
        return text + "\n" + insert, None
    return text[: eol + 1] + insert + "\n" + text[eol + 1 :], None


def _retry_windowed(content: str, search: str, replace: str, hint: str) -> tuple[str, str | None]:
    """以 hint 为中心的小窗口内重试模糊匹配。"""
    pos = content.find(hint)
    if pos == -1:
        return content, "context hint not found"
    start = max(0, pos - 500)
    end = min(len(content), pos + 2000)
    window_new, _count, error = fuzzy_find_and_replace(content[start:end], search, replace, replace_all=False)
    if error is not None:
        return content, error
    return content[:start] + window_new + content[end:], None


def _apply_hunks(content: str, hunks: list[Hunk]) -> tuple[str, str | None]:
    """依次应用 hunk，返回 (新内容, 错误)；校验与实际写入共用，结果一致。"""
    for hunk in hunks:
        search, replace = _hunk_text(hunk, " -"), _hunk_text(hunk, " +")
        if not search:
            if hunk.context_hint:
                content, error = _insert_at_hint(content, hunk.context_hint, replace)
                if error is not None:
                    return content, error
            else:
                content = content.rstrip("\n") + "\n" + replace + "\n"
            continue
        new_content, _count, error = fuzzy_find_and_replace(content, search, replace, replace_all=False)
        if error is not None and hunk.context_hint:
            new_content, error = _retry_windowed(content, search, replace, hunk.context_hint)
        if error is not None:
            label = f"'{hunk.context_hint}'" if hunk.context_hint else "(no hint)"
            return content, f"hunk {label} not found — {error}" + format_no_match_hint(error, search, content)
        content = new_content
    return content, None


@dataclass(slots=True)
class _FileState:
    source: str | None = None
    text: str | None = None
    link_target: str | None = None


@dataclass(slots=True)
class _PlannedChange:
    operation: PatchOperation
    content: str = ""
    before: _FileState | None = None

    def apply(self, files: FileOperations) -> WriteResult:
        op, path = self.operation, self.operation.file_path
        expected = self.before.text if self.before is not None else None
        link_target = self.before.link_target if self.before is not None else None
        if link_target is not None and op.operation in (OperationType.DELETE, OperationType.MOVE):
            if files.read_link(path) != link_target:
                return WriteResult(error="Link changed after preflight")
        elif expected is not None:
            current = files.read_file_raw(path)
            if current.error or current.content != expected:
                return WriteResult(error=current.error or "File changed after preflight")
        match op.operation:
            case OperationType.ADD:
                if files.exists(path):
                    return WriteResult(error="Destination appeared after preflight")
                return files.write_file(path, self.content)
            case OperationType.UPDATE:
                return files.write_file(path, self.content)
            case OperationType.DELETE:
                if expected is None and not files.exists(path):
                    return WriteResult(error="File disappeared after preflight")
                return files.delete_file(path)
            case OperationType.MOVE:
                assert op.new_path is not None
                if (expected is None and not files.exists(path)) or files.exists(op.new_path):
                    return WriteResult(error="Source or destination changed after preflight")
                return files.move_file(path, op.new_path)

    def diff(self) -> str:
        op, path = self.operation, self.operation.file_path
        before = self.before.text if self.before is not None else None
        match op.operation:
            case OperationType.ADD:
                lines = _to_lf(self.content)[0].removesuffix("\n").split("\n") if self.content else []
                return f"--- /dev/null\n+++ b/{path}\n" + "\n".join(f"+{line}" for line in lines)
            case OperationType.UPDATE:
                return _unified_diff(_to_lf(before or "")[0], _to_lf(self.content)[0], path)
            case OperationType.DELETE:
                return _unified_diff(before, "", path) if before else f"# Deleted: {path}"
            case OperationType.MOVE:
                return f"# Moved: {path} -> {op.new_path}"


def _plan_operations(operations: list[PatchOperation], files: FileOperations) -> list[_PlannedChange]:
    """在虚拟文件状态上按顺序准备整份补丁。"""
    staged: dict[str, _FileState | None] = {}
    changes: list[_PlannedChange] = []
    paths = dict.fromkeys(path for op in operations for path in (op.file_path, op.new_path) if path is not None)
    keys = files.patch_path_keys(paths)

    def state(path: str) -> _FileState | None:
        key = keys[path]
        if key not in staged:
            staged[key] = _FileState(source=path, link_target=files.read_link(path)) if files.exists(path) else None
        return staged[key]

    for op in operations:
        path = op.file_path
        key = keys[path]
        if op.operation == OperationType.UPDATE and key not in staged:
            read = files.read_file_raw(path)
            if read.error:
                raise ValueError(f"{path}: {read.error}")
            staged[key] = _FileState(source=path, text=read.content)
        current = state(path)
        if op.operation == OperationType.ADD:
            if current is not None:
                raise ValueError(f"{path}: already exists")
            added = [line.content for hunk in op.hunks for line in hunk.lines if line.prefix == "+"]
            content = "\n".join(added) + "\n" if added else ""
            staged[key] = _FileState(text=_strip_bom(content)[0])
            changes.append(_PlannedChange(op, content))
            continue
        if current is None:
            raise ValueError(f"{path}: file not found")
        if op.operation == OperationType.MOVE:
            if not op.new_path or state(op.new_path) is not None:
                raise ValueError(f"{op.new_path or path}: invalid or existing move destination")
            staged[key] = None
            staged[keys[op.new_path]] = current
            changes.append(_PlannedChange(op, before=current))
            continue
        if (
            current.source is not None
            and current.text is None
            and (op.operation == OperationType.UPDATE or current.link_target is None)
        ):
            read = files.read_file_raw(current.source)
            if read.error:
                if op.operation == OperationType.UPDATE:
                    raise ValueError(f"{path}: {read.error}")
            else:
                current.text = read.content
        if op.operation == OperationType.DELETE:
            staged[key] = None
            changes.append(_PlannedChange(op, before=current))
            continue
        assert current.text is not None
        before, ending = _to_lf(current.text)
        after, error = _apply_hunks(before, op.hunks)
        if error is not None:
            raise ValueError(f"{path}: {error}")
        content = _restore_line_endings(after, ending)
        if (
            changes
            and keys[(previous := changes[-1]).operation.file_path] == key
            and previous.operation.operation in (OperationType.ADD, OperationType.UPDATE)
        ):
            previous.content = match_existing_format(content, previous.content)
            content = previous.content
        else:
            changes.append(_PlannedChange(op, content, current))
        staged[key] = _FileState(text=_strip_bom(content)[0])
    return changes


def apply_v4a_operations(operations: list[PatchOperation], file_ops: FileOperations) -> PatchResult:
    """两阶段：先整体校验，全部通过后才依次落盘。"""
    if not operations:
        return PatchResult(
            error="Patch contained no operations (missing `*** Begin Patch` header or no file sections)."
        )
    try:
        changes = _plan_operations(operations, file_ops)
    except ValueError as error:
        return PatchResult(error=f"Patch validation failed (no files were modified): {error}")
    files_modified: list[str] = []
    files_created: list[str] = []
    files_deleted: list[str] = []
    all_diffs: list[str] = []
    lint: dict[str, Any] = {}
    apply_errors: list[str] = []
    for change in changes:
        op = change.operation
        try:
            outcome = change.apply(file_ops)
        except Exception as e:
            apply_errors.append(f"Error processing {op.file_path}: {e}")
            continue
        if outcome.error is not None:
            apply_errors.append(f"Failed to {op.operation.value} {op.file_path}: {outcome.error}")
            continue
        match op.operation:
            case OperationType.ADD:
                files_created.append(op.file_path)
            case OperationType.DELETE:
                files_deleted.append(op.file_path)
            case OperationType.MOVE:
                files_modified.append(f"{op.file_path} -> {op.new_path}")
            case OperationType.UPDATE:
                files_modified.append(op.file_path)
        if outcome.lint is not None:
            lint[op.file_path] = outcome.lint
        all_diffs.append(change.diff())
    return PatchResult(
        success=not apply_errors,
        diff="\n".join(all_diffs),
        files_modified=files_modified,
        files_created=files_created,
        files_deleted=files_deleted,
        lint=lint or None,
        error=(
            "Apply phase failed; files listed as modified/created/deleted were changed, the rest were not. "
            "Re-read the affected files before retrying:\n" + "\n".join(f"  • {e}" for e in apply_errors)
            if apply_errors
            else None
        ),
    )

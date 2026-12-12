import json
import logging
import math
import re
from datetime import UTC, date, datetime
from typing import Any, TypeGuard, overload

from pydantic import BaseModel

from infrastructure.constants import DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES
from infrastructure.timezone import parse_timezone

logger = logging.getLogger(__name__)

TIME_NOTE_ZH_HEAD = "（系统时间："
TIME_NOTE_EN_HEAD = "(System time:"
# CJK 表意文字、兼容表意、扩展 B、全角形式与 CJK 标点/部首——与西文分别计价。
_CJK_RUNS = re.compile("[⸀-⹿⺀-⻿　-〿㇀-㇯㈀-㏿㐀-䶿一-鿿豈-﫿＀-￯ -⁯𠀀-𲎯]+")


def apply_partial(obj: Any, payload: BaseModel, /, *, exclude: set[str] | None = None) -> None:
    """把显式提交且非 None 的字段写到 ORM 对象。"""
    for field, value in payload.model_dump(exclude_unset=True, exclude=exclude).items():
        if value is None:
            continue
        setattr(obj, field, value)


_INVALID_DB_TEXT = re.compile(r"[\x00\ud800-\udfff]")


def valid_db_text(value: str) -> bool:
    return "\x00" not in value if value.isascii() else _INVALID_DB_TEXT.search(value) is None


def valid_identifier(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and bool(value) and not value.isspace() and value.isprintable()


def _valid_json(value: object) -> bool:
    if isinstance(value, dict):
        return all(_valid_json(key) and _valid_json(item) for key, item in value.items())
    if isinstance(value, list):
        return all(map(_valid_json, value))
    if isinstance(value, str):
        return valid_db_text(value)
    return not isinstance(value, float) or math.isfinite(value)


def _unique_json_object(entries: list[tuple[str, object]]) -> dict[str, object]:
    value = dict(entries)
    if len(value) != len(entries):
        raise ValueError("JSON 对象含重复字段")
    return value


def strict_json_loads(text: str | bytes) -> Any:
    """协议和工具输入必须无重复键，数值和字符串可在 JSONB 与 UTF-8 间往返。"""
    try:
        value = json.loads(text, object_pairs_hook=_unique_json_object)
        if not _valid_json(value):
            raise ValueError("JSON 含非法字符或非有限数值")
        return value
    except RecursionError as exc:
        raise ValueError("JSON 嵌套过深") from exc


def safe_json_loads(text: str, default: Any = None) -> Any:
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


def strip_outer_code_fence(raw: str) -> str:
    """只去掉完整的最外层围栏，保留正文中的反引号。"""
    cleaned = raw.strip()
    if cleaned.startswith("```"):
        first_newline = cleaned.find("\n")
        if first_newline != -1 and cleaned.endswith("```") and len(cleaned) > first_newline + 3:
            cleaned = cleaned[first_newline + 1 : -3].strip()
    return cleaned


def parse_llm_json(text: str | None) -> Any:
    if not text:
        return None
    s = text.strip()
    if s.startswith("```"):
        if (lines := s.splitlines()) and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].startswith("```"):
            lines = lines[:-1]
        s = "\n".join(lines).strip()
    try:
        return strict_json_loads(s)
    except json.JSONDecodeError:
        pass
    except ValueError:
        return None
    for opening, closing in (("{", "}"), ("[", "]")):
        start, end = s.find(opening), s.rfind(closing)
        if start != -1 and end > start:
            try:
                return strict_json_loads(s[start : end + 1])
            except json.JSONDecodeError:
                continue
            except ValueError:
                return None
    return None


def tool_error(msg: str) -> str:
    return json.dumps({"success": False, "error": msg}, ensure_ascii=False)


def utc_now() -> datetime:
    return datetime.now(UTC)


def ensure_utc(dt: datetime) -> datetime:
    """无时区值按 UTC 解释。"""
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt


@overload
def _safe_localize(dt: None, tz_str: str | None) -> None: ...


@overload
def _safe_localize(dt: datetime, tz_str: str | None) -> datetime: ...


def _safe_localize(dt: datetime | None, tz_str: str | None) -> datetime | None:
    if dt is None:
        return None
    dt = ensure_utc(dt)
    zone = parse_timezone(tz_str) or UTC
    return dt.astimezone(zone)


def local_date(dt: datetime, tz_str: str | None) -> date:
    """本地日历日期；时区缺失或无效时按 UTC。"""
    return _safe_localize(dt, tz_str).date()


def format_local_iso(dt: datetime | None, tz_str: str | None) -> str | None:
    """带时区偏移的本地 ISO 时间（秒精度）；时区缺失或无效时按 UTC。"""
    localized = _safe_localize(dt, tz_str)
    return localized.isoformat(timespec="seconds") if localized is not None else None


def _zh_period(hour: int) -> str:
    if hour < 6:
        return "凌晨"
    if hour < 9:
        return "清晨"
    if hour < 12:
        return "上午"
    if hour < 14:
        return "中午"
    if hour < 18:
        return "下午"
    return "晚上"


def format_local_date_str(dt: datetime | None, tz_str: str | None, lang: str = "zh") -> str | None:
    localized = _safe_localize(dt, tz_str)
    if localized is None:
        return None
    is_zh = (lang or "").strip().lower() == "zh"
    return f"{localized.year}年{localized.month}月{localized.day}日" if is_zh else localized.strftime("%A, %B %d, %Y")


def format_day_marker(dt: datetime | None, tz_str: str | None, lang: str = "zh") -> str | None:
    localized = _safe_localize(dt, tz_str)
    if localized is None:
        return None
    if (lang or "").strip().lower() == "zh":
        wd = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"][localized.weekday()]
        return f"--- {localized.year}年{localized.month}月{localized.day}日 {wd} ---"
    return f"--- {localized.strftime('%A, %B %d, %Y')} ---"


def is_time_context_text(text: str) -> bool:
    text = text.lstrip()
    return (text.startswith("--- ") and text.endswith(" ---")) or text.startswith(
        (TIME_NOTE_ZH_HEAD, TIME_NOTE_EN_HEAD)
    )


def format_elapsed_duration(delta_seconds: float, lang: str = "zh") -> str:
    s = max(0, int(delta_seconds))
    is_zh = (lang or "").strip().lower() == "zh"
    if s < 60:
        return "刚刚" if is_zh else "just now"
    if s < 3600:
        mins = s // 60
        return f"{mins}分钟" if is_zh else f"{mins} min"
    if s < 86400:
        hours = s // 3600
        mins = (s % 3600) // 60
        if is_zh:
            return f"{hours}小时{mins}分钟" if mins > 0 else f"{hours}小时"
        return f"{hours}h {mins}m" if mins > 0 else f"{hours}h"
    days = s // 86400
    hours = (s % 86400) // 3600
    if is_zh:
        return f"{days}天{hours}小时" if hours > 0 else f"{days}天"
    return f"{days}d {hours}h" if hours > 0 else f"{days}d"


def format_time_anchor(
    dt: datetime | None, prev_dt: datetime | None, tz_str: str | None, lang: str = "zh"
) -> str | None:
    localized = _safe_localize(dt, tz_str)
    if localized is None:
        return None
    is_zh = (lang or "").strip().lower() == "zh"
    time_str = (
        f"{_zh_period(localized.hour)} {localized.hour:02d}:{localized.minute:02d}"
        if is_zh
        else f"{localized.hour:02d}:{localized.minute:02d}"
    )

    elapsed_str = None
    if prev_dt is not None:
        prev_localized = _safe_localize(prev_dt, tz_str)
        if prev_localized is not None:
            delta = (localized - prev_localized).total_seconds()
            if delta >= 0:
                elapsed_str = format_elapsed_duration(delta, lang)

    if is_zh:
        if elapsed_str:
            return f"{TIME_NOTE_ZH_HEAD}{time_str}，距上次对话 {elapsed_str}）"
        return f"{TIME_NOTE_ZH_HEAD}{time_str}）"
    if elapsed_str:
        return f"{TIME_NOTE_EN_HEAD} {time_str}, {elapsed_str} since last message)"
    return f"{TIME_NOTE_EN_HEAD} {time_str})"


def resolve_language(language: object) -> str:
    """规范化到受支持的语言代码；非字符串或不支持时回退到默认（设置值来自客户端同步，类型不可信）。"""
    lang = language.strip().lower() if isinstance(language, str) else ""
    return lang if lang in SUPPORTED_LANGUAGES else DEFAULT_LANGUAGE


def resolve_prompt_text(texts: dict[str, str], language: str | None) -> str:
    """按语言从双语 dict 取文本；未知 lang 走 resolve_language 回退到 DEFAULT_LANGUAGE；dict 缺失则二次回退。"""
    lang = resolve_language(language)
    if lang not in texts:
        logger.warning("prompt block missing %r translation; falling back to %s", lang, DEFAULT_LANGUAGE)
        return texts.get(DEFAULT_LANGUAGE, "")
    return texts[lang]


def coerce_int(value: Any, default: int | None) -> int | None:
    """``int(value)`` + fallback；允许 ``default=None`` 表示「非法」信号。"""
    if value is None:
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def cjk_count(text: str) -> int:
    if text.isascii():
        return 0
    # 分段限制中西文交替时的临时对象数。
    span = 2048
    return sum(sum(map(len, _CJK_RUNS.findall(text, start, start + span))) for start in range(0, len(text), span))


def tokens_from_counts(length: int, cjk: int) -> int:
    """同一文本分段统计时只在最后取整。"""
    return int(cjk * 1.3 + (length - cjk + 3) // 4)


def approx_text_tokens(text: str) -> int:
    if text.isascii():
        return (len(text) + 3) // 4
    return tokens_from_counts(len(text), cjk_count(text))

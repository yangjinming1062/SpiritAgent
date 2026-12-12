"""领域检索共用的分词、向量空间与排名，不持有业务数据。"""

import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from itertools import zip_longest
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel
from sqlalchemy import ColumnElement, SQLColumnExpression, or_

from .ai.llm_client import embedding_model_key, generate_embeddings, resolve_embedding_provider
from .database import SESSION_LOCAL

RRF_K = 60
SEARCH_TERM_MAX = 16
_CJK_RUN = re.compile(r"[一-鿿㐀-䶿]+")
_WORD = re.compile(r"[^\s一-鿿㐀-䶿,，。！？!?；;：、\-—_()\[\]【】（）…“”\"《》〈〉「」『』～~/·]+")
_WORD_CHAR = re.compile(r"[^\W_]")


@dataclass(frozen=True)
class QueryEmbedding:
    vector: list[float]
    model_key: str


class SearchStatus(BaseModel):
    mode: Literal["hybrid", "keyword", "timeline"]
    indexing: bool = False


def _remaining_ngrams(run: str) -> Iterator[str]:
    yield from (run[i : i + 2] for i in range(1, len(run) - 1))
    yield from (run[i : i + 3] for i in range(len(run) - 2))


def _search_terms(text: str) -> Iterator[str]:
    for match in _WORD.finditer(text):
        word = match.group().strip("'‘’")
        if _WORD_CHAR.search(word) and not (len(word) == 1 and word.isdigit()):
            yield word
    queues: dict[str, Iterator[str]] = {}
    for match in _CJK_RUN.finditer(text):
        run = match.group()
        yield run[:2]
        if len(run) > 2 and run not in queues:
            queues[run] = _remaining_ngrams(run)
    for column in zip_longest(*queues.values()):
        yield from (term for term in column if term is not None)


def extract_search_terms(query: str, *, limit: int = SEARCH_TERM_MAX) -> list[str]:
    """汉字分句轮流取 2/3-gram，达到配额即停止生成。"""
    if limit < 1:
        return []
    terms: dict[str, None] = {}
    for term in _search_terms((query or "").lower()):
        terms[term] = None
        if len(terms) >= limit:
            break
    return list(terms)


def term_match(field: SQLColumnExpression[str], term: str) -> ColumnElement[bool]:
    # 汉字没有大小写，使用 LIKE 保留三元组索引并避免逐词对全文转小写。
    if _CJK_RUN.fullmatch(term):
        return field.like(f"%{term}%")
    return field.icontains(term, autoescape=True)


def any_term_match(terms: Sequence[str], *fields: SQLColumnExpression[str]) -> ColumnElement[bool]:
    # 单字和短汉字词可合并成一次扫描。只允许汉字拼入表达式，其他输入按字面量匹配。
    if 3 <= len(terms) <= SEARCH_TERM_MAX and all(len(word) <= 3 and _CJK_RUN.fullmatch(word) for word in terms):
        pattern = f"[{''.join(terms)}]" if all(len(word) == 1 for word in terms) else "|".join(terms)
        return or_(*(field.regexp_match(pattern) for field in fields))
    return or_(*(term_match(field, word) for word in terms for field in fields))


def fuse_rankings(*rankings: list[int]) -> dict[int, float]:
    scores: dict[int, float] = {}
    for ranking in rankings:
        for rank, identifier in enumerate(ranking, 1):
            scores[identifier] = scores.get(identifier, 0.0) + 1.0 / (RRF_K + rank)
    return scores


async def embed_search_query(user_id: int, query: str) -> QueryEmbedding | None:
    if not query.strip():
        return None
    async with SESSION_LOCAL() as db:
        provider = await resolve_embedding_provider(db, user_id)
    vectors = await generate_embeddings([query], provider, user_id=user_id, purpose="query")
    if provider is None or not vectors:
        return None
    return QueryEmbedding(vectors[0], embedding_model_key(provider.config))


def local_date_bounds(
    date_from: date | None, date_to: date | None, timezone: str
) -> tuple[datetime | None, datetime | None]:
    if date_from is not None and date_to is not None and date_from > date_to:
        raise ValueError("开始日期不能晚于结束日期")
    zone = ZoneInfo(timezone)
    start = datetime.combine(date_from, time.min, zone) if date_from is not None and date_from > date.min else None
    end = (
        datetime.combine(date_to + timedelta(days=1), time.min, zone)
        if date_to is not None and date_to < date.max
        else None
    )
    return start, end

from collections.abc import Callable, Collection
from datetime import datetime

from pgvector import Vector
from pgvector.sqlalchemy import Vector as VectorType
from sqlalchemy import (
    BigInteger,
    ColumnElement,
    DateTime,
    Dialect,
    Identity,
    MetaData,
    SQLColumnExpression,
    Text,
    any_,
    func,
    literal,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.sql.selectable import TableValuedAlias

# 约束使用稳定名称，供 Alembic autogenerate 比对。
_NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "pk": "%(table_name)s_pkey",
    "fk": "%(table_name)s_%(column_0_N_name)s_fkey",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
}


class EmbeddingVector(VectorType):
    """asyncpg 使用连接上的 pgvector 二进制编码，避免逐个浮点数拼接 SQL 文本。"""

    cache_ok = True
    render_bind_cast = True  # VALUES 中未定类型的列会被 PostgreSQL 推断为 text。

    def bind_processor(self, dialect: Dialect) -> Callable[[object], str | None] | None:
        return None if dialect.driver == "asyncpg" else super().bind_processor(dialect)


def vector_array(vectors: list[list[float]]) -> ColumnElement[list[Vector]]:
    # Vector 区分一维向量数组与浮点数矩阵。
    return literal([Vector(vector) for vector in vectors], ARRAY(EmbeddingVector(), dimensions=1))


class ModelBase(DeclarativeBase):
    __abstract__ = True
    __mapper_args__ = {"eager_defaults": True}
    metadata = MetaData(naming_convention=_NAMING_CONVENTION)

    id: Mapped[int] = mapped_column(BigInteger, Identity(), primary_key=True)


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


def id_in(column: SQLColumnExpression[int], ids: Collection[int]) -> ColumnElement[bool]:
    """一个 BIGINT 数组绑定整个集合，避免超出 asyncpg 参数数量上限。"""
    return column == any_(literal(list(ids), type_=ARRAY(BigInteger)))


def id_value_pairs(pairs: Collection[tuple[int, int]]) -> TableValuedAlias:
    """成对绑定 ID 与对应的版本或进度，按位置展开，避免交叉匹配。"""
    ids, values = [], []
    for identifier, value in pairs:
        ids.append(identifier)
        values.append(value)
    return (
        func.unnest(literal(ids, ARRAY(BigInteger)), literal(values, ARRAY(BigInteger)))
        .table_valued("id", "value")
        .render_derived()
    )


def text_in(column: SQLColumnExpression[str], values: Collection[str]) -> ColumnElement[bool]:
    return column == any_(literal(list(values), type_=ARRAY(Text)))

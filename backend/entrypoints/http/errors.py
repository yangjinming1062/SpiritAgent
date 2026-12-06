"""HTTP 异常、校验和中间件统一使用公开错误信封。"""

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from features.scenes.service import SceneError, SceneNotFoundError, SceneStateError
from features.visuals.repository import VisualError, VisualNotFoundError, VisualStateError
from infrastructure.api_errors import ApiErrorResponse, api_error
from infrastructure.request_errors import RequestError
from pydantic import JsonValue
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

_MAX_REPORTED_FIELDS = 20


def error_response(
    status: int,
    message: str,
    *,
    code: str | None = None,
    details: JsonValue = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content=ApiErrorResponse(error=api_error(status, message, code=code, details=details)).model_dump(mode="json"),
        headers={"Cache-Control": "no-store", **(headers or {})},
    )


async def http_exception_handler(request: Request, exc: HTTPException) -> JSONResponse:
    return error_response(exc.status_code, str(exc.detail), headers=exc.headers)


async def request_exception_handler(request: Request, exc: RequestError) -> JSONResponse:
    return error_response(exc.status_code, exc.message, code=exc.code, details=exc.details)


async def material_exception_handler(request: Request, exc: SceneError | VisualError) -> JSONResponse:
    if isinstance(exc, SceneNotFoundError):
        return error_response(404, "找不到对应的场景", details={"reason": str(exc)})
    if isinstance(exc, VisualNotFoundError):
        return error_response(404, str(exc))
    status = 409 if isinstance(exc, (SceneStateError, VisualStateError)) else 400
    return error_response(status, str(exc))


async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    errors = exc.errors()
    if not errors:
        return error_response(422, "请求参数无效，请核对请求字段与格式。")
    fields = []
    for error in errors[:_MAX_REPORTED_FIELDS]:
        loc = [
            item.encode("utf-8", "backslashreplace").decode("utf-8") if isinstance(item, str) else item
            for item in error["loc"]
        ]
        field = ".".join(str(item) for item in loc)
        kind = error["type"]
        match kind:
            case "json_invalid":
                message = "请求体不是有效的 JSON，请检查引号、逗号和括号。"
            case "missing":
                message = "请提供此字段。" if field != "body" else "请发送请求体，并设置正确的 Content-Type。"
            case "extra_forbidden":
                message = "请检查字段拼写，或移除此字段。"
            case _:
                message = str(error["msg"]).encode("utf-8", "backslashreplace").decode("utf-8")
        fields.append({"loc": loc, "msg": message, "type": kind})
    first = fields[0]
    location = ".".join(str(item) for item in first["loc"])
    summary = first["msg"] if first["type"] == "json_invalid" else f"{location} · {first['msg']}"
    return error_response(422, summary, details={"fields": fields, "field_error_count": len(errors)})

"""MiMo 音视频 Chat Completions 请求与统一 Responses 消费契约的转换。"""

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from io import StringIO
from typing import Any, Literal, Self

from openai import AsyncOpenAI
from openai.types.chat import ChatCompletion
from openai.types.completion_usage import CompletionUsage
from openai.types.responses import Response, ResponseOutputItem

from infrastructure.ai.providers._companion_format import chat_completion_response


@dataclass(frozen=True)
class AudioResponseEvent:
    type: Literal[
        "response.output_text.delta",
        "response.reasoning_text.delta",
        "audio.tool_call.started",
        "response.refusal.delta",
        "response.output_item.done",
        "response.completed",
        "response.incomplete",
    ]
    delta: str | None = None
    item: ResponseOutputItem | None = None
    response: Response | None = None
    output_index: int | None = None


def _parts(parts: list[dict]) -> list[dict]:
    converted = []
    for part in parts:
        kind = part.get("type")
        if kind in {"input_text", "output_text"}:
            converted.append({"type": "text", "text": part.get("text", "")})
        elif kind == "input_image":
            converted.append({"type": "image_url", "image_url": {"url": part["image_url"]}})
        elif kind == "input_video":
            converted.append({"type": "video_url", "video_url": {"url": part["video_url"]}})
        elif kind == "input_audio":
            converted.append(
                {
                    "type": "input_audio",
                    "input_audio": {
                        "data": part.get("data") or part.get("audio_url"),
                        "format": part.get("format", "wav"),
                    },
                }
            )
        else:
            raise ValueError("音频调用包含未支持的消息部件")
    return converted


def audio_chat_request(kwargs: dict[str, Any]) -> dict[str, Any]:
    messages: list[dict] = []
    if kwargs.get("instructions"):
        messages.append({"role": "system", "content": kwargs["instructions"]})
    inputs = kwargs.get("input")
    if isinstance(inputs, str):
        inputs = [{"role": "user", "content": inputs}]
    reasoning = ""
    for item in inputs or []:
        kind = item.get("type")
        if kind == "reasoning":
            reasoning += "".join(
                part.get("text", "")
                for key in ("content", "summary")
                for part in item.get(key, [])
                if isinstance(part, dict)
            )
        elif kind == "function_call":
            call = {
                "id": item["call_id"],
                "type": "function",
                "function": {"name": item["name"], "arguments": item["arguments"]},
            }
            if messages and messages[-1].get("tool_calls"):
                messages[-1]["tool_calls"].append(call)
            else:
                messages.append(
                    {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [call],
                        **({"reasoning_content": reasoning} if reasoning else {}),
                    }
                )
            reasoning = ""
        elif kind == "function_call_output":
            output = item.get("output", "")
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": item["call_id"],
                    "content": _parts(output)
                    if isinstance(output, list)
                    else output
                    if isinstance(output, str)
                    else json.dumps(output, ensure_ascii=False),
                }
            )
        else:
            content = item.get("content", "")
            parts = _parts(content) if isinstance(content, list) else content
            if item.get("role") == "assistant" and isinstance(parts, list):
                parts = "\n".join(part["text"] for part in parts if part["type"] == "text")
            messages.append({"role": item.get("role", "user"), "content": parts})
    request: dict[str, Any] = {
        "model": kwargs["model"],
        "messages": messages,
        "max_completion_tokens": kwargs["max_output_tokens"],
        "stream": bool(kwargs.get("stream")),
        "store": False,
    }
    for key in ("temperature", "timeout", "extra_headers"):
        if key in kwargs:
            request[key] = kwargs[key]
    if request.get("extra_headers", {}).get("Idempotency-Key"):
        request["extra_headers"] = {
            **request["extra_headers"],
            "Idempotency-Key": request["extra_headers"]["Idempotency-Key"] + ":audio-chat",
        }
    if options := kwargs.get("reasoning"):
        request["reasoning_effort"] = options["effort"]
    if tools := kwargs.get("tools"):
        request["tools"] = [
            {"type": "function", "function": {key: value for key, value in tool.items() if key != "type"}}
            for tool in tools
        ]
    if kwargs.get("tool_choice") is not None:
        request["tool_choice"] = kwargs["tool_choice"]
    if text_format := kwargs.get("text", {}).get("format"):
        request["response_format"] = (
            {"type": "json_schema", "json_schema": {key: value for key, value in text_format.items() if key != "type"}}
            if text_format["type"] == "json_schema"
            else {"type": text_format["type"]}
        )
    if request["stream"]:
        request["stream_options"] = {"include_usage": True}
    return request


@dataclass(slots=True)
class _ToolCall:
    id: str = ""
    name: StringIO = field(default_factory=StringIO)
    arguments: StringIO = field(default_factory=StringIO)

    def complete(self) -> dict:
        return {
            "id": self.id,
            "type": "function",
            "function": {"name": self.name.getvalue(), "arguments": self.arguments.getvalue()},
        }


class AudioChatStream:
    def __init__(self, stream: Any, model: str) -> None:
        self._stream = stream
        self._model = model
        self._iterator = self._events()
        self._closed = False
        self.usage: CompletionUsage | None = None

    def __aiter__(self) -> Self:
        return self

    async def __anext__(self) -> AudioResponseEvent:
        return await self._iterator.__anext__()

    async def close(self) -> None:
        await self._iterator.aclose()
        await self._close_stream()

    async def _close_stream(self) -> None:
        if not self._closed:
            self._closed = True
            await self._stream.close()

    async def _events(self) -> AsyncIterator[AudioResponseEvent]:
        text = ""
        reasoning = ""
        refusal = ""
        calls: dict[int, _ToolCall] = {}
        response_id = ""
        created = 0
        finish = None
        try:
            async for chunk in self._stream:
                if response_id and chunk.id and response_id != chunk.id:
                    raise ValueError("音频流响应身份发生变化")
                response_id = chunk.id or response_id
                created = chunk.created or created
                self.usage = chunk.usage or self.usage
                for choice in chunk.choices:
                    if choice.index != 0 or len(chunk.choices) != 1 or finish is not None:
                        raise ValueError("音频流包含多余的响应或终态后的内容")
                    delta = choice.delta
                    if delta.content:
                        text += delta.content
                        yield AudioResponseEvent("response.output_text.delta", delta=delta.content)
                    if value := getattr(delta, "reasoning_content", None):
                        reasoning += value
                        yield AudioResponseEvent("response.reasoning_text.delta", delta=value)
                    if delta.refusal:
                        refusal += delta.refusal
                        yield AudioResponseEvent("response.refusal.delta", delta=delta.refusal)
                    for call in delta.tool_calls or []:
                        if not calls:
                            # Chat 片段尚无 Responses 输出序号，终态前只标记工具轮，防止按半截正文结算。
                            yield AudioResponseEvent("audio.tool_call.started")
                        if type(call.index) is not int or call.index < 0:
                            raise ValueError("音频流工具调用序号无效")
                        if call.index not in calls:
                            calls[call.index] = _ToolCall()
                        current = calls[call.index]
                        if call.id:
                            if current.id and current.id != call.id:
                                raise ValueError("音频流工具调用身份发生变化")
                            current.id = call.id
                        if call.function:
                            current.name.write(call.function.name or "")
                            current.arguments.write(call.function.arguments or "")
                    finish = choice.finish_reason or finish
            if finish is None:
                raise RuntimeError("音频流在完成状态之前结束")
            if calls and max(calls) != len(calls) - 1:
                raise ValueError("音频流工具调用序号不连续")
            completion = ChatCompletion.model_validate(
                {
                    "id": response_id,
                    "created": created,
                    "model": self._model,
                    "object": "chat.completion",
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": finish,
                            "message": {
                                "role": "assistant",
                                "content": text or None,
                                "reasoning_content": reasoning,
                                "refusal": refusal or None,
                                "tool_calls": [calls[index].complete() for index in range(len(calls))] or None,
                            },
                        }
                    ],
                    "usage": self.usage,
                }
            )
            response = chat_completion_response(completion)
            for index, item in enumerate(response.output):
                yield AudioResponseEvent("response.output_item.done", item=item, output_index=index)
            yield AudioResponseEvent(
                "response.completed" if response.status == "completed" else "response.incomplete", response=response
            )
        finally:
            await self._close_stream()


class AudioChatResponsesClient:
    def __init__(self, client: AsyncOpenAI) -> None:
        self._client = client
        self.base_url = client.base_url
        self.responses = self

    async def create(self, **kwargs: Any) -> Response | AudioChatStream:
        result = await self._client.chat.completions.create(**audio_chat_request(kwargs))
        if kwargs.get("stream"):
            return AudioChatStream(result, kwargs["model"])
        return chat_completion_response(result)

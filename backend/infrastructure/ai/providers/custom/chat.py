from typing import ClassVar

from infrastructure.ai.providers.base import ChatProvider


class CustomChatProvider(ChatProvider):
    """端点填到版本前缀，SDK 自动追加 /responses。"""

    provider_name = "custom"
    supports_json_object: ClassVar[bool] = True
    supports_image: ClassVar[bool] = True  # input_image 为 Responses 标准部件

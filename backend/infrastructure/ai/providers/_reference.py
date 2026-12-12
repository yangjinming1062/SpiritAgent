import base64
from urllib.parse import urlparse

from infrastructure.ai.providers.http import download_bytes


def _parse_data_uri(reference: str) -> tuple[bytes, str] | None:
    if not reference.startswith("data:"):
        return None
    meta, _, payload = reference.partition(",")
    if not payload or not meta.lower().endswith(";base64"):
        raise ValueError("reference_image requires a non-empty base64 data URI")
    mime = meta[5:].split(";", 1)[0] or "image/jpeg"
    try:
        return base64.b64decode(payload, validate=True), mime
    except ValueError as exc:
        raise ValueError("invalid base64 payload in reference_image data URI") from exc


async def resolve_reference_bytes(reference_image: str) -> tuple[bytes, str]:
    from_uri = _parse_data_uri(reference_image)
    if from_uri is not None:
        return from_uri

    parsed = urlparse(reference_image)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("reference_image must be a data URI or http(s) URL")

    data = await download_bytes(reference_image)
    ct = "image/jpeg"
    if data.startswith(b"\x89PNG"):
        ct = "image/png"
    elif data.startswith(b"RIFF") and b"WEBP" in data[:12]:
        ct = "image/webp"
    return data, ct

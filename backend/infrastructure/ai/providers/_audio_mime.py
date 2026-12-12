def audio_extension_for_mime(mime: str) -> str:
    if "wav" in mime:
        return "wav"
    if "mpeg" in mime or "mp3" in mime:
        return "mp3"
    if "ogg" in mime:
        return "ogg"
    if "flac" in mime:
        return "flac"
    if "m4a" in mime or "mp4" in mime:
        return "m4a"
    if "webm" in mime:
        return "webm"
    return "wav"

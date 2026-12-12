"""复核权重与本机 CPU 推理。"""

from pathlib import Path
from typing import TYPE_CHECKING

from infrastructure.config import SETTINGS

if TYPE_CHECKING:
    from onnxruntime import InferenceSession


def review_model_path(name: str) -> Path:
    configured = Path(SETTINGS.data_dir) / "models" / name
    return configured if configured.is_file() else Path("/opt/spiritagent/models") / name


def cpu_session(path: Path, *, threads: int, quiet: bool = False) -> "InferenceSession":
    # 导入会启动原生后台线程。仅本机推理需要运行时，退出时避免遥测回调访问已释放的锁。
    import onnxruntime as ort

    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    if quiet:
        options.log_severity_level = 3
    return ort.InferenceSession(str(path), sess_options=options, providers=["CPUExecutionProvider"])

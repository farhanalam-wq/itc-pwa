"""DeepFilterNet3 processing helpers for the Modal denoise service."""

from __future__ import annotations

import base64
import importlib.metadata
import subprocess
from hashlib import sha256
from pathlib import Path

import numpy as np

MODEL = "DeepFilterNet3"
MODEL_PATH = Path("/model-weights") / MODEL
SAMPLE_RATE = 48_000
OUTPUT_MIME_TYPE = "audio/ogg"
MAX_OUTPUT_BYTES = 8 * 1024 * 1024
_MODEL = None
_DF_STATE = None


def model_version() -> str:
    try:
        return importlib.metadata.version("deepfilternet")
    except importlib.metadata.PackageNotFoundError:
        return "unknown"


def _run_ffmpeg(args: list[str], audio: bytes) -> bytes:
    process = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", *args],
        input=audio,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if process.returncode != 0 or not process.stdout:
        raise ValueError("The audio could not be decoded.")
    return process.stdout


def decode_to_pcm(audio: bytes) -> bytes:
    """Decode any supported container to 48 kHz mono signed 16-bit PCM."""
    return _run_ffmpeg(
        [
            "-i", "pipe:0",
            "-map", "0:a:0",
            "-ac", "1",
            "-ar", str(SAMPLE_RATE),
            "-f", "s16le",
            "pipe:1",
        ],
        audio,
    )


def encode_opus(pcm: bytes) -> bytes:
    """Encode enhanced PCM as a 48 kHz mono Opus stream in OGG."""
    return _run_ffmpeg(
        [
            "-f", "s16le",
            "-ar", str(SAMPLE_RATE),
            "-ac", "1",
            "-i", "pipe:0",
            "-c:a", "libopus",
            "-b:a", "64k",
            "-f", "ogg",
            "pipe:1",
        ],
        pcm,
    )


def download_weights() -> None:
    from df.utils import download_file

    if not (MODEL_PATH / "config.ini").is_file():
        url = f"https://raw.githubusercontent.com/Rikorose/DeepFilterNet/v0.5.6/models/{MODEL}.zip"
        download_file(url, str(MODEL_PATH.parent), extract=True)


def load_model():
    """Load DeepFilterNet3 once per container and cache the resolved state."""
    global _MODEL, _DF_STATE
    if _MODEL is not None and _DF_STATE is not None:
        return _MODEL, _DF_STATE

    from df.enhance import init_df

    model, df_state, _ = init_df(model_base_dir=str(MODEL_PATH), log_file=None)
    _MODEL, _DF_STATE = model.eval(), df_state
    return _MODEL, _DF_STATE


def enhance_pcm(pcm: bytes) -> bytes:
    import torch
    from df.enhance import enhance

    model, df_state = load_model()
    samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    # DeepFilterNet computes features from a NumPy array on the CPU, then moves them to the model's device.
    audio = torch.from_numpy(samples).unsqueeze(0)
    with torch.inference_mode():
        enhanced = enhance(model, df_state, audio, pad=True)
    enhanced = enhanced.squeeze(0).detach().cpu().numpy()
    return np.clip(np.rint(enhanced * 32768.0), -32768, 32767).astype(np.int16).tobytes()


def denoise(audio: bytes) -> dict[str, object]:
    """Decode, denoise, and re-encode one recording for the API transport."""
    pcm = decode_to_pcm(audio)
    if not pcm:
        raise ValueError("The recording contains no usable audio.")
    enhanced = encode_opus(enhance_pcm(pcm))
    if not enhanced:
        raise ValueError("DeepFilterNet produced no audio.")
    if len(enhanced) > MAX_OUTPUT_BYTES:
        raise OverflowError("The denoised artifact exceeds the transport limit.")
    return {
        "audioBase64": base64.b64encode(enhanced).decode("ascii"),
        "audioSha256": sha256(enhanced).hexdigest(),
        "byteLength": len(enhanced),
        "durationMs": round(len(pcm) / (SAMPLE_RATE * 2) * 1000),
        "sampleRateHz": SAMPLE_RATE,
        "model": MODEL,
        "modelVersion": model_version(),
        "mimeType": OUTPUT_MIME_TYPE,
    }

"""Authenticated asynchronous DeepFilterNet3 inference for server denoising."""

import base64
import logging
import re
from pathlib import Path
from time import perf_counter

import modal

MAX_INPUT_BYTES = 26 * 1024 * 1024
MODEL_MOUNT = "/model-weights"
AUDIO_HELPER = Path(__file__).with_name("denoise.py")
JOB_ID_PATTERN = re.compile(r"fc-[A-Za-z0-9_-]{8,96}")

app = modal.App("itc-denoise-staging")
models = modal.Volume.from_name("itc-denoise-staging-models", create_if_missing=True)
issued_jobs = modal.Dict.from_name("itc-denoise-staging-jobs", create_if_missing=True)
logger = logging.getLogger(__name__)

gpu_image = (
    # DeepFilterLib 0.5.6 publishes a Linux wheel for Python 3.11.
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install(
        "torch==2.5.1+cu124",
        "torchaudio==2.5.1+cu124",
        extra_index_url="https://download.pytorch.org/whl/cu124",
    )
    .pip_install_from_requirements(str(AUDIO_HELPER.with_name("requirements.txt")))
    .apt_install("git")  # DeepFilterNet invokes git while initializing its logger.
    .env({"OMP_NUM_THREADS": "2"})
    .add_local_file(AUDIO_HELPER, "/root/denoise.py")
)
web_image = modal.Image.debian_slim(python_version="3.12").pip_install("fastapi==0.121.3")


@app.function(
    image=gpu_image,
    volumes={MODEL_MOUNT: models},
    timeout=600,
)
def download_model():
    """Warm the DeepFilterNet cache into the shared volume before deployment."""
    from denoise import download_weights, load_model

    download_weights()
    load_model()
    models.commit()
    print("Cached DeepFilterNet3 model weights.")


@app.cls(
    image=gpu_image,
    gpu=["L4", "A10"],
    cpu=2,
    memory=4096,
    max_containers=2,
    scaledown_window=60,
    timeout=600,
    volumes={MODEL_MOUNT: models.with_mount_options(read_only=True)},
)
class Denoiser:
    @modal.enter()
    def load_model(self):
        from denoise import load_model

        load_model()

    @modal.method()
    def run(self, audio: bytes, mime_type: str):
        from denoise import denoise

        started_at = perf_counter()
        result = denoise(audio)
        return {
            **result,
            "inputMimeType": mime_type,
            "inferenceMs": round((perf_counter() - started_at) * 1000),
        }


@app.function(image=web_image, memory=512)
@modal.asgi_app(requires_proxy_auth=True)
def api():
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response

    web = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def error(code, message, retryable):
        return {"code": code, "message": message, "retryable": retryable}

    async def read_audio(request: Request):
        audio = bytearray()
        async for chunk in request.stream():
            if len(audio) + len(chunk) > MAX_INPUT_BYTES:
                return None, JSONResponse(
                    {"error": error("audio_too_large", "The prepared audio exceeds the denoise transport limit.", False)},
                    status_code=413,
                )
            audio.extend(chunk)
        if not audio:
            return None, JSONResponse(
                {"error": error("invalid_audio", "Send a nonempty audio body.", False)},
                status_code=400,
            )
        return bytes(audio), None

    async def job_result(job_id: str):
        if not JOB_ID_PATTERN.fullmatch(job_id):
            return None, JSONResponse(
                {"error": error("invalid_job_id", "Invalid denoise job ID.", False)},
                status_code=400,
            )
        try:
            if not await issued_jobs.contains.aio(job_id):
                return None, {
                    "state": "failed",
                    "error": error("job_unavailable", "Unknown or expired denoise job.", False),
                }
            call = modal.FunctionCall.from_id(job_id)
            return await call.get.aio(timeout=0), None
        except modal.exception.FunctionTimeoutError:
            return None, {
                "state": "failed",
                "error": error("denoise_timeout", "Denoising exceeded its processing time limit.", True),
            }
        except TimeoutError:
            return None, {"state": "processing"}
        except (modal.exception.NotFoundError, modal.exception.OutputExpiredError):
            return None, {
                "state": "failed",
                "error": error("job_unavailable", "The denoise job is unknown or its result expired.", False),
            }
        except (
            modal.exception.ConnectionError,
            modal.exception.InternalError,
            modal.exception.ResourceExhaustedError,
            modal.exception.ServiceError,
        ) as exc:
            logger.warning("Could not poll denoise: %s", type(exc).__name__)
            return None, JSONResponse(
                {"error": error("poll_unavailable", "Modal could not check the denoise job status.", True)},
                status_code=503,
            )
        except Exception as exc:
            logger.warning("Could not retrieve denoise result: %s", type(exc).__name__)
            return None, {
                "state": "failed",
                "error": error("denoise_failed", "Modal could not complete denoising.", True),
            }

    @web.post("/jobs", status_code=202)
    async def submit(request: Request):
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/octet-stream":
            return JSONResponse(
                {"error": error("unsupported_media_type", "Send prepared audio as application/octet-stream.", False)},
                status_code=415,
            )
        mime_type = request.headers.get("x-audio-mime-type", "audio/ogg").split(";", 1)[0].strip().lower()
        audio, failure = await read_audio(request)
        if failure is not None:
            return failure
        try:
            call = await Denoiser().run.spawn.aio(audio, mime_type)
            await issued_jobs.put.aio(call.object_id, True)
        except Exception as exc:
            logger.warning("Could not submit denoise: %s", type(exc).__name__)
            return JSONResponse(
                {"error": error("submit_failed", "Modal could not submit the denoise job.", True)},
                status_code=503,
            )
        return {"jobId": call.object_id}

    @web.get("/jobs/{job_id}")
    async def status(job_id: str):
        result, failure = await job_result(job_id)
        if failure is not None:
            return failure
        if not isinstance(result, dict):
            return {
                "state": "failed",
                "error": error("denoise_failed", "Modal returned an invalid denoise result.", True),
            }
        result = dict(result)
        result.pop("audioBase64", None)
        return {"state": "completed", "result": result}

    @web.get("/jobs/{job_id}/audio")
    async def audio(job_id: str):
        result, failure = await job_result(job_id)
        if failure is not None:
            return failure
        if not isinstance(result, dict) or not isinstance(result.get("audioBase64"), str):
            return JSONResponse(
                {"error": error("denoise_audio_unavailable", "The denoised audio is unavailable.", False)},
                status_code=404,
            )
        try:
            payload = base64.b64decode(result["audioBase64"], validate=True)
        except ValueError:
            return JSONResponse(
                {"error": error("denoise_audio_invalid", "The denoised audio payload is invalid.", False)},
                status_code=500,
            )
        return Response(content=payload, media_type=result.get("mimeType", "audio/ogg"))

    return web

"""Settings from the environment. Variables are CLASSIFIER_* except shared ones."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path


class ConfigError(ValueError):
    pass


@dataclass(frozen=True)
class Config:
    database_url: str
    #: Where renditions are fetched over HTTP: the media CDN.
    media_url: str
    port: int = 3007
    #: Ozone's base URL. Unset: dry run, verdicts are only logged (see worker).
    ozone_url: str | None = None
    #: Ozone's admin password (Basic auth). A secret; never logged.
    ozone_admin_password: str | None = None
    #: The DID recorded as each event's author in Ozone.
    ozone_created_by: str | None = None
    #: The AppView, for immediate takedowns on a hash match. Optional.
    appview_url: str | None = None
    appview_admin_password: str | None = None
    #: Name the video blob in takedowns. Ozone 0.1.111 fails (HTTP 500) on a
    #: blob takedown when it pushes to no service, so turn this off there.
    takedown_blobs: bool = True
    model_dir: Path = Path("/models")
    hash_list: Path | None = None
    #: PDQ Hamming distance at or below which a frame matches a listed hash.
    hash_max_distance: int = 31
    #: PDQ quality below which a frame's hash is ignored (blank or flat frames).
    hash_min_quality: int = 50
    #: A video whose highest frame NSFW score reaches this goes to review.
    nsfw_threshold: float = 0.5
    frames: int = 8
    poll_interval_s: float = 5.0
    batch_size: int = 20
    #: Attempts on one video before it is reported for human review instead.
    max_attempts: int = 3
    ffmpeg_timeout_s: float = 120.0
    #: Screen speech too (ADR-0013 amendment). Off by default; off changes nothing.
    audio: bool = False
    #: faster-whisper model size: "tiny" or "base" (see audio_assets.MODELS).
    audio_model: str = "tiny"
    #: Where the speech model and lexicon are downloaded on first start.
    audio_dir: Path = Path("/models/audio")
    #: A lexicon file to use instead of the downloaded default.
    audio_lexicon: Path | None = None
    #: Spoken language passed to Whisper; skips language detection.
    audio_language: str = "en"
    #: Only this much audio from the start of a video is transcribed.
    audio_max_s: float = 180.0

    @property
    def dry_run(self) -> bool:
        return self.ozone_url is None


def _int(env: Mapping[str, str], name: str, default: int, minimum: int = 0) -> int:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as error:
        raise ConfigError(f"{name} must be an integer, got {raw!r}") from error
    if value < minimum:
        raise ConfigError(f"{name} must be at least {minimum}")
    return value


def _float(env: Mapping[str, str], name: str, default: float) -> float:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError as error:
        raise ConfigError(f"{name} must be a number, got {raw!r}") from error


def _optional(env: Mapping[str, str], name: str) -> str | None:
    value = env.get(name, "").strip()
    return value or None


def _switch(env: Mapping[str, str], name: str) -> bool:
    raw = env.get(name, "").strip().lower() or "off"
    if raw not in ("on", "off"):
        raise ConfigError(f'{name} must be "on" or "off", got {raw!r}')
    return raw == "on"


def load_config(env: Mapping[str, str] = os.environ) -> Config:
    database_url = _optional(env, "DATABASE_URL")
    if database_url is None:
        raise ConfigError("DATABASE_URL is required")
    media_url = _optional(env, "CLASSIFIER_MEDIA_URL")
    if media_url is None:
        raise ConfigError("CLASSIFIER_MEDIA_URL is required (the media CDN's base URL)")

    ozone_url = _optional(env, "CLASSIFIER_OZONE_URL")
    password = _optional(env, "CLASSIFIER_OZONE_ADMIN_PASSWORD")
    created_by = _optional(env, "CLASSIFIER_OZONE_DID")
    if ozone_url is not None and (password is None or created_by is None):
        raise ConfigError(
            "CLASSIFIER_OZONE_URL needs CLASSIFIER_OZONE_ADMIN_PASSWORD and CLASSIFIER_OZONE_DID"
        )

    appview_url = _optional(env, "CLASSIFIER_APPVIEW_URL")
    appview_password = _optional(env, "CLASSIFIER_APPVIEW_ADMIN_PASSWORD")
    if (appview_url is None) != (appview_password is None):
        raise ConfigError(
            "set both CLASSIFIER_APPVIEW_URL and CLASSIFIER_APPVIEW_ADMIN_PASSWORD, or neither"
        )

    threshold = _float(env, "CLASSIFIER_NSFW_THRESHOLD", 0.5)
    if not 0 < threshold <= 1:
        raise ConfigError("CLASSIFIER_NSFW_THRESHOLD must be in (0, 1]")

    hash_list = _optional(env, "CLASSIFIER_HASH_LIST")
    audio_model = env.get("CLASSIFIER_AUDIO_MODEL", "").strip() or "tiny"
    if audio_model not in ("tiny", "base"):
        raise ConfigError(f'CLASSIFIER_AUDIO_MODEL must be "tiny" or "base", got {audio_model!r}')
    audio_lexicon = _optional(env, "CLASSIFIER_AUDIO_LEXICON")
    audio_max_s = _float(env, "CLASSIFIER_AUDIO_MAX_S", 180.0)
    if audio_max_s <= 0:
        raise ConfigError("CLASSIFIER_AUDIO_MAX_S must be positive")
    return Config(
        database_url=database_url,
        media_url=media_url.rstrip("/"),
        port=_int(env, "PORT", 3007, minimum=1),
        ozone_url=ozone_url.rstrip("/") if ozone_url else None,
        ozone_admin_password=password,
        ozone_created_by=created_by,
        appview_url=appview_url.rstrip("/") if appview_url else None,
        appview_admin_password=appview_password,
        takedown_blobs=env.get("CLASSIFIER_TAKEDOWN_BLOBS", "true").strip().lower()
        not in ("0", "false", "no", "off"),
        model_dir=Path(env.get("CLASSIFIER_MODEL_DIR", "/models")),
        hash_list=Path(hash_list) if hash_list else None,
        hash_max_distance=_int(env, "CLASSIFIER_HASH_MAX_DISTANCE", 31),
        hash_min_quality=_int(env, "CLASSIFIER_HASH_MIN_QUALITY", 50),
        nsfw_threshold=threshold,
        frames=_int(env, "CLASSIFIER_FRAMES", 8, minimum=1),
        poll_interval_s=_float(env, "CLASSIFIER_POLL_INTERVAL_S", 5.0),
        batch_size=_int(env, "CLASSIFIER_BATCH_SIZE", 20, minimum=1),
        max_attempts=_int(env, "CLASSIFIER_MAX_ATTEMPTS", 3, minimum=1),
        ffmpeg_timeout_s=_float(env, "CLASSIFIER_FFMPEG_TIMEOUT_S", 120.0),
        audio=_switch(env, "CLASSIFIER_AUDIO"),
        audio_model=audio_model,
        audio_dir=Path(env.get("CLASSIFIER_AUDIO_DIR", "").strip() or "/models/audio"),
        audio_lexicon=Path(audio_lexicon) if audio_lexicon else None,
        audio_language=env.get("CLASSIFIER_AUDIO_LANGUAGE", "").strip() or "en",
        audio_max_s=audio_max_s,
    )

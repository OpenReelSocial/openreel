"""Process entrypoint: `python -m classifier`."""

from __future__ import annotations

import logging
import signal
import sys
from types import FrameType

import httpx

from .app import create_server, serve_in_background
from .audio import AudioScreen, Lexicon, WhisperTranscriber
from .audio_assets import (
    DEFAULT_LEXICON_NAME,
    MODELS,
    AssetError,
    ensure_lexicon,
    ensure_model,
)
from .config import Config, ConfigError, load_config
from .db import PostgresStore
from .hashing import HashList
from .log import configure_logging
from .nsfw import OnnxNsfwScorer
from .ozone import LoggingModerator, Moderator, OzoneModerator
from .worker import Worker

log = logging.getLogger("classifier")


def load_audio_screen(config: Config) -> AudioScreen:
    """Fetches (first start) and loads the speech model and lexicon."""
    with httpx.Client(
        follow_redirects=True, timeout=120, headers={"user-agent": "openreel-classifier"}
    ) as client:
        model_dir = ensure_model(client, config.audio_dir, config.audio_model)
        if config.audio_lexicon is None:
            lexicon = Lexicon.load(ensure_lexicon(client, config.audio_dir), DEFAULT_LEXICON_NAME)
        else:
            lexicon = Lexicon.load(config.audio_lexicon)
    return AudioScreen(
        WhisperTranscriber(model_dir, MODELS[config.audio_model].name, config.audio_language),
        lexicon,
        max_seconds=config.audio_max_s,
        timeout_s=config.ffmpeg_timeout_s,
    )


def main() -> int:
    configure_logging()
    try:
        config = load_config()
    except ConfigError as error:
        log.error("invalid configuration", extra={"error": str(error)})
        return 2

    http = httpx.Client(timeout=30, headers={"user-agent": "openreel-classifier"})
    moderator: Moderator
    # load_config sets all three or none of the Ozone settings.
    if (
        config.ozone_url is None
        or config.ozone_admin_password is None
        or config.ozone_created_by is None
    ):
        log.warning("CLASSIFIER_OZONE_URL is unset: dry run, verdicts are only logged")
        moderator = LoggingModerator(log)
    else:
        moderator = OzoneModerator(
            http,
            ozone_url=config.ozone_url,
            admin_password=config.ozone_admin_password,
            created_by=config.ozone_created_by,
            appview_url=config.appview_url,
            appview_admin_password=config.appview_admin_password,
            takedown_blobs=config.takedown_blobs,
        )

    audio = None
    if config.audio:
        try:
            audio = load_audio_screen(config)
        except (AssetError, OSError) as error:
            # Fail closed: running without the screen that was asked for would
            # label videos safe that it never listened to.
            log.error(
                "CLASSIFIER_AUDIO=on but the audio screen could not load",
                extra={"error": str(error)},
            )
            return 1

    store = PostgresStore(config.database_url)
    worker = Worker(
        config=config,
        store=store,
        moderator=moderator,
        scorer=OnnxNsfwScorer(config.model_dir),
        hashes=HashList.load(config.hash_list),
        http=http,
        audio=audio,
    )

    server = create_server("0.0.0.0", config.port, worker.status)  # noqa: S104
    serve_in_background(server)

    def shutdown(signum: int, _frame: FrameType | None) -> None:
        log.info("shutting down", extra={"signal": signum})
        worker.stop()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    log.info(
        "classifier started",
        extra={
            "port": config.port,
            "dryRun": config.dry_run,
            "nsfwThreshold": config.nsfw_threshold,
            "frames": config.frames,
            "blockToAppview": config.appview_url is not None,
            "audio": None if audio is None else audio.name,
        },
    )
    worker.run_forever()
    server.shutdown()
    store.close()
    http.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

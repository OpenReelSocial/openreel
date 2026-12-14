"""Process entrypoint: `python -m classifier`."""

from __future__ import annotations

import logging
import signal
import sys
from types import FrameType

import httpx

from .app import create_server, serve_in_background
from .config import ConfigError, load_config
from .db import PostgresStore
from .hashing import HashList
from .log import configure_logging
from .nsfw import OnnxNsfwScorer
from .ozone import LoggingModerator, Moderator, OzoneModerator
from .worker import Worker

log = logging.getLogger("classifier")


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

    store = PostgresStore(config.database_url)
    worker = Worker(
        config=config,
        store=store,
        moderator=moderator,
        scorer=OnnxNsfwScorer(config.model_dir),
        hashes=HashList.load(config.hash_list),
        http=http,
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
        },
    )
    worker.run_forever()
    server.shutdown()
    store.close()
    http.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

import pytest

from classifier.config import ConfigError, load_config

BASE = {"DATABASE_URL": "postgres://x/y", "CLASSIFIER_MEDIA_URL": "http://media-cdn:8080/"}


def test_defaults_are_a_dry_run() -> None:
    config = load_config(BASE)
    assert config.dry_run
    assert config.media_url == "http://media-cdn:8080"
    assert config.nsfw_threshold == 0.5
    assert config.hash_list is None
    assert config.port == 3007


def test_requires_database_and_media() -> None:
    with pytest.raises(ConfigError, match="DATABASE_URL"):
        load_config({"CLASSIFIER_MEDIA_URL": "http://m"})
    with pytest.raises(ConfigError, match="CLASSIFIER_MEDIA_URL"):
        load_config({"DATABASE_URL": "postgres://x"})


def test_ozone_needs_password_and_did() -> None:
    with pytest.raises(ConfigError, match="CLASSIFIER_OZONE_ADMIN_PASSWORD"):
        load_config({**BASE, "CLASSIFIER_OZONE_URL": "http://ozone:3000"})
    config = load_config(
        {
            **BASE,
            "CLASSIFIER_OZONE_URL": "http://ozone:3000/",
            "CLASSIFIER_OZONE_ADMIN_PASSWORD": "pw",
            "CLASSIFIER_OZONE_DID": "did:web:mod.example",
        }
    )
    assert not config.dry_run
    assert config.ozone_url == "http://ozone:3000"


def test_appview_settings_come_in_pairs() -> None:
    with pytest.raises(ConfigError, match="neither"):
        load_config({**BASE, "CLASSIFIER_APPVIEW_URL": "http://appview:3001"})


def test_blob_takedowns_default_on() -> None:
    assert load_config(BASE).takedown_blobs
    assert not load_config({**BASE, "CLASSIFIER_TAKEDOWN_BLOBS": "false"}).takedown_blobs


@pytest.mark.parametrize("value", ["0", "1.5", "abc"])
def test_rejects_bad_threshold(value: str) -> None:
    with pytest.raises(ConfigError):
        load_config({**BASE, "CLASSIFIER_NSFW_THRESHOLD": value})

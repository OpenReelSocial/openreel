"""Downloads the speech model and the default lexicon, pinned and verified.

Audio screening is off by default, so the image does not carry these: the
worker fetches them on its first start with `CLASSIFIER_AUDIO=on`, into
`CLASSIFIER_AUDIO_DIR` (mount a volume there to keep them across container
recreation). Every file is pinned to a revision and checked against its
SHA-256 before it is used; a mismatch is an error, never a fallback. Nothing
here is committed to the repository.

To fetch ahead of time (a build step, or a local run of the model test):

    uv run python -m classifier.audio_assets .models/audio tiny
"""

from __future__ import annotations

import hashlib
import os
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import httpx


@dataclass(frozen=True)
class Asset:
    url: str
    sha256: str


@dataclass(frozen=True)
class SpeechModel:
    #: Recorded in Ozone events, so a model change is visible in the history.
    name: str
    files: dict[str, Asset]


_TOKENIZER = "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"
_VOCABULARY = "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"


def _whisper(size: str, revision: str, config: str, weights: str) -> SpeechModel:
    """A Systran/faster-whisper-<size> snapshot at `revision`, by file digest."""
    base = f"https://huggingface.co/Systran/faster-whisper-{size}/resolve/{revision}"
    digests = {
        "config.json": config,
        "model.bin": weights,
        "tokenizer.json": _TOKENIZER,
        "vocabulary.txt": _VOCABULARY,
    }
    return SpeechModel(
        f"faster-whisper-{size}@{revision[:7]}",
        {name: Asset(f"{base}/{name}", digest) for name, digest in digests.items()},
    )


#: OpenAI Whisper (MIT) converted to CTranslate2 by Systran (MIT). Stored as
#: float16; quantized to int8 when loaded.
MODELS: dict[str, SpeechModel] = {
    # 75 MB.
    "tiny": _whisper(
        "tiny",
        "d90ca5fe260221311c53c58e660288d3deb8d356",
        "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8",
        "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1",
    ),
    # 142 MB.
    "base": _whisper(
        "base",
        "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
        "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a",
        "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9",
    ),
}

#: The English "List of Dirty, Naughty, Obscene, and Otherwise Bad Words"
#: (CC-BY-4.0, https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words),
#: 403 terms, one per line. Attribution is in docs/architecture/classifier.md.
DEFAULT_LEXICON = Asset(
    "https://raw.githubusercontent.com/LDNOOBW/"
    "List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words/"
    "5faf2ba42d7b1c0977169ec3611df25a3c08eb13/en",
    "af851ecef1d5f212caba17339b12ac39cc2fef7d78c74876f67237644fcee8bd",
)
DEFAULT_LEXICON_NAME = "ldnoobw-en@5faf2ba"


class AssetError(Exception):
    """A download failed or did not match its pinned digest."""


def _digest(path: Path) -> str:
    sha = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            sha.update(chunk)
    return sha.hexdigest()


def fetch(client: httpx.Client, asset: Asset, target: Path) -> Path:
    """`target`, downloading it first unless it is already there and intact."""
    if target.exists() and _digest(target) == asset.sha256:
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, partial = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.")
    try:
        with os.fdopen(fd, "wb") as out, client.stream("GET", asset.url) as response:
            if response.status_code != 200:
                raise AssetError(f"{asset.url}: HTTP {response.status_code}")
            for chunk in response.iter_bytes(1 << 20):
                out.write(chunk)
        actual = _digest(Path(partial))
        if actual != asset.sha256:
            raise AssetError(f"{asset.url}: SHA-256 {actual}, expected {asset.sha256}")
        Path(partial).replace(target)
    except httpx.HTTPError as error:
        raise AssetError(f"{asset.url}: {type(error).__name__}: {error}") from error
    finally:
        Path(partial).unlink(missing_ok=True)
    return target


def ensure_model(client: httpx.Client, root: Path, size: str) -> Path:
    """The model directory for `size`, with every file present and verified."""
    model = MODELS[size]
    directory = root / f"faster-whisper-{size}"
    for name, asset in model.files.items():
        fetch(client, asset, directory / name)
    return directory


def ensure_lexicon(client: httpx.Client, root: Path) -> Path:
    return fetch(client, DEFAULT_LEXICON, root / "lexicon-ldnoobw-en.txt")


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3) or (len(argv) == 3 and argv[2] not in MODELS):
        print(f"usage: python -m classifier.audio_assets DIR [{'|'.join(MODELS)}]")
        return 2
    root, size = Path(argv[1]), argv[2] if len(argv) == 3 else "tiny"
    with httpx.Client(follow_redirects=True, timeout=120) as client:
        print(ensure_model(client, root, size))
        print(ensure_lexicon(client, root))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

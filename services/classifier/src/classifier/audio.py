"""Speech screening (ADR-0013 amendment): transcript, then a lexicon.

Off unless `CLASSIFIER_AUDIO=on`. The audio comes from the same smallest
rendition the frames do (every rendition carries the same AAC track), decoded
by single-threaded ffmpeg to 16 kHz mono. faster-whisper transcribes it on
one CPU thread with int8 weights, skipping silence with its bundled VAD. The
transcript is matched against a word list, and any match sends the video to a
moderator instead of `safe`. Audio never blocks and never approves on its
own: a clean transcript only means the frames decide.

A word list is crude. It knows no context (quotes, reclaimed words, song
lyrics) and misses anything not on it, so it is a reason for a person to
listen, never a verdict.
"""

from __future__ import annotations

import re
import subprocess
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import numpy as np

SAMPLE_RATE = 16_000
#: Characters of transcript quoted to the moderator around the first match.
EXCERPT_CHARS = 300
_WORD = re.compile(r"[\w']+")


class AudioError(Exception):
    """The audio could not be decoded or transcribed. Retried, then reported."""


def extract_audio(source: str, max_seconds: float, timeout_s: float) -> np.ndarray:
    """The first `max_seconds` of the first audio track as 16 kHz mono float32.

    A video without audio gives an empty array, not an error.
    """
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        # Only network inputs: a playlist cannot pull in local files.
        "-protocol_whitelist",
        "http,https,tcp,tls,crypto",
        "-threads",
        "1",
        "-t",
        f"{max_seconds:.3f}",
        "-i",
        source,
        # The trailing '?' makes a missing audio track yield no output.
        "-map",
        "0:a:0?",
        "-vn",
        "-ac",
        "1",
        "-ar",
        str(SAMPLE_RATE),
        "-f",
        "s16le",
        "pipe:1",
    ]
    try:
        result = subprocess.run(command, capture_output=True, timeout=timeout_s, check=False)
    except subprocess.TimeoutExpired as error:
        raise AudioError(f"ffmpeg (audio) timed out after {timeout_s:.0f}s") from error
    if result.returncode != 0:
        stderr = result.stderr.decode(errors="replace").strip()[-500:]
        # With no audio track, '0:a:0?' maps nothing and ffmpeg refuses to
        # write an empty output. That is a silent video, not a failure.
        if "does not contain any stream" in stderr:
            return np.zeros(0, dtype=np.float32)
        raise AudioError(f"ffmpeg (audio) exited {result.returncode}: {stderr}")
    pcm = result.stdout[: len(result.stdout) // 2 * 2]
    return np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0


class Transcriber(Protocol):
    name: str

    def transcribe(self, audio: np.ndarray) -> str: ...


class WhisperTranscriber:
    """faster-whisper on CPU, int8, one thread. Loads the model on first use."""

    def __init__(self, model_dir: Path, name: str, language: str | None) -> None:
        self.name = name
        self._model_dir = model_dir
        self._language = language
        self._model = None

    def transcribe(self, audio: np.ndarray) -> str:
        if audio.size == 0:
            return ""
        if self._model is None:
            # Imported here so the service starts without it when audio is off.
            from faster_whisper import WhisperModel

            self._model = WhisperModel(
                str(self._model_dir),
                device="cpu",
                compute_type="int8",
                cpu_threads=1,
                num_workers=1,
            )
        try:
            segments, _info = self._model.transcribe(
                audio,
                language=self._language,
                beam_size=1,
                vad_filter=True,
                condition_on_previous_text=False,
            )
            return " ".join(segment.text.strip() for segment in segments).strip()
        except Exception as error:
            raise AudioError(f"transcription failed: {type(error).__name__}: {error}") from error


@dataclass(frozen=True)
class LexiconMatch:
    term: str
    #: The label a moderator is asked to consider, if the list names one.
    label: str | None


class Lexicon:
    """Terms matched as whole words (or whole word sequences), case-insensitively.

    One term per line; `#` starts a comment. A term may be followed by a tab
    and a candidate label (`<term>\\t<label>`); untagged terms propose none.
    """

    def __init__(self, name: str, entries: Iterable[tuple[str, str | None]]) -> None:
        self.name = name
        self._terms: dict[tuple[str, ...], LexiconMatch] = {}
        for term, label in entries:
            words = tuple(_WORD.findall(term.lower()))
            if words:
                self._terms.setdefault(words, LexiconMatch(" ".join(words), label))
        self._longest = max((len(words) for words in self._terms), default=0)

    @classmethod
    def load(cls, path: Path, name: str | None = None) -> Lexicon:
        entries: list[tuple[str, str | None]] = []
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            term, _, label = raw.partition("\t")
            entries.append((term.strip(), label.strip() or None))
        return cls(name or path.name, entries)

    def __len__(self) -> int:
        return len(self._terms)

    def find(self, text: str) -> tuple[list[LexiconMatch], int | None]:
        """Distinct matches in order of appearance, and where the first starts."""
        spans = [(m.group(0).lower(), m.start()) for m in _WORD.finditer(text)]
        words = [word for word, _ in spans]
        found: list[LexiconMatch] = []
        first: int | None = None
        for i in range(len(words)):
            for n in range(min(self._longest, len(words) - i), 0, -1):
                match = self._terms.get(tuple(words[i : i + n]))
                if match is not None:
                    if match not in found:
                        found.append(match)
                    if first is None:
                        first = spans[i][1]
                    break
        return found, first


@dataclass(frozen=True)
class AudioFinding:
    """What the speech screen heard. `matches` empty means nothing flagged."""

    model: str
    lexicon: str
    seconds: float
    transcript_chars: int
    matches: tuple[LexiconMatch, ...] = ()
    #: Transcript around the first match, for the moderator; empty without one.
    excerpt: str = ""

    @property
    def flagged(self) -> bool:
        return bool(self.matches)

    @property
    def candidate_label(self) -> str | None:
        return next((m.label for m in self.matches if m.label), None)

    def summary(self) -> str:
        if not self.flagged:
            return f"no listed terms in {self.seconds:.0f}s of speech ({self.model})"
        terms = ", ".join(f"'{m.term}'" for m in self.matches[:10])
        return (
            f"transcript of {self.seconds:.0f}s matched {len(self.matches)} term(s) from "
            f"{self.lexicon}: {terms} ({self.model})"
        )


class AudioScreen:
    def __init__(
        self,
        transcriber: Transcriber,
        lexicon: Lexicon,
        *,
        max_seconds: float,
        timeout_s: float,
    ) -> None:
        self._transcriber = transcriber
        self._lexicon = lexicon
        self._max_seconds = max_seconds
        self._timeout_s = timeout_s

    @property
    def name(self) -> str:
        return self._transcriber.name

    def screen(self, source: str) -> AudioFinding:
        audio = extract_audio(source, self._max_seconds, self._timeout_s)
        return self.screen_transcript(
            self._transcriber.transcribe(audio), seconds=audio.size / SAMPLE_RATE
        )

    def screen_transcript(self, transcript: str, *, seconds: float) -> AudioFinding:
        matches, first = self._lexicon.find(transcript)
        excerpt = ""
        if first is not None:
            start = max(0, first - EXCERPT_CHARS // 2)
            excerpt = transcript[start : start + EXCERPT_CHARS].strip()
        return AudioFinding(
            model=self._transcriber.name,
            lexicon=self._lexicon.name,
            seconds=seconds,
            transcript_chars=len(transcript),
            matches=tuple(matches),
            excerpt=excerpt,
        )

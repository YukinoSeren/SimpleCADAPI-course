"""Plan one scope-limited diameter edit inside a fresh isolated worker.

The caller owns the frozen snapshot, independent acceptance contract, equivalent
rebuild, candidate validation and commit. This module never writes project files.
"""
from __future__ import annotations

from pathlib import Path

from .provenance.members import rewrite
from .provenance.syntax import SourceError, digest
from .provenance.trace import Run, proof, rebuild, validate_target

__all__ = ["plan", "SourceError"]


def _from_run(run: Run, target: dict, diameter_mm: float) -> dict:
    validate_target(target, diameter_mm)
    tool, binding = proof(run, target)
    module = tool.sites[-1].module
    level, equivalent, candidate = rewrite(run, tool, diameter_mm / 2, binding)
    binding.update(path=module.relative, originalSha256=module.sha, level=level,
                   equivalentSha256=digest(equivalent.encode()), candidateSha256=digest(candidate.encode()))
    return dict(path=module.relative, originalSha256=module.sha, level=level,
                equivalent=equivalent, candidate=candidate, binding=binding)


def plan(entry: Path, target: dict, diameter_mm: float) -> dict:
    """Use a verified native target from acceptance.freeze; never accept raw click text here."""
    try:
        validate_target(target, diameter_mm)
        return _from_run(rebuild(Path(entry)), target, diameter_mm)
    except SourceError:
        raise
    except Exception as exc:
        raise SourceError(f"重建或追溯失败，无法证明唯一来源（{type(exc).__name__}）") from exc

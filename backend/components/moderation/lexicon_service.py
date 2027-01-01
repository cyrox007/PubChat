"""Persist moderated dictionary revisions under a singleton PostgreSQL row lock.

No revision activates automatically: the entire rollout is OFF/SHADOW-only until
separate content-write enforcement #146 is audited and accepted.
"""
from __future__ import annotations

from datetime import datetime

from fastapi import HTTPException
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from components.moderation.lexicon_matcher import simulate_rules
from components.moderation.lexicon_model import (
    ModerationLexiconAudit, ModerationLexiconRevision, ModerationLexiconState,
)
from components.moderation.lexicon_schemas import LexiconActivate, LexiconBatchCompare, LexiconRevisionCreate


def _missing_revision() -> HTTPException:
    return HTTPException(status_code=404, detail={"error_type": "lexicon_revision_not_found"})


async def _state(db: AsyncSession, *, lock: bool = False) -> ModerationLexiconState:
    statement = select(ModerationLexiconState).where(ModerationLexiconState.id == 1)
    if lock:
        statement = statement.with_for_update().execution_options(populate_existing=True)
    state = (await db.execute(statement)).scalar_one_or_none()
    if state is None:
        raise HTTPException(status_code=503, detail={"error_type": "lexicon_migration_required"})
    return state


def _revision_projection(row: ModerationLexiconRevision) -> dict:
    return {
        "revision": row.revision,
        "rules": row.rules,
        "reason": row.reason,
        "created_at": row.created_at.isoformat(),
        "created_by_account_uid": str(row.created_by_account_uid) if row.created_by_account_uid else None,
    }


def _activation_generation():
    # The append-only audit UID is monotonic for committed mode changes because
    # all writers acquire the same singleton row lock. Draft creation is not
    # a mode change; revision or mode alone cannot detect an ABA rollback.
    latest = select(ModerationLexiconAudit.uid).where(
        ModerationLexiconAudit.action.in_(("activated", "disabled"))
    ).order_by(ModerationLexiconAudit.uid.desc()).limit(1).scalar_subquery()
    return func.coalesce(latest, 0)


async def list_policy(db: AsyncSession) -> dict:
    # Observe the state and its generation in the SAME PostgreSQL statement.
    row = (await db.execute(
        select(ModerationLexiconState, _activation_generation())
        .where(ModerationLexiconState.id == 1).execution_options(populate_existing=True)
    )).one_or_none()
    if row is None:
        raise HTTPException(status_code=503, detail={"error_type": "lexicon_migration_required"})
    state, generation = row
    rows = (await db.execute(
        select(ModerationLexiconRevision).order_by(ModerationLexiconRevision.revision.desc()).limit(25)
    )).scalars().all()
    active = next((row for row in rows if row.revision == state.active_revision), None)
    if state.active_revision and active is None:
        active = await db.get(ModerationLexiconRevision, state.active_revision)
    return {
        "active_revision": state.active_revision,
        "activation_generation": generation,
        "mode": state.mode,
        "enforced": False,
        "active_rules": active.rules if active else [],
        "revisions": [
            {k: v for k, v in _revision_projection(row).items() if k != "rules"}
            for row in rows
        ],
    }


async def get_revision(db: AsyncSession, revision: int) -> dict:
    if revision == 0:
        return {"revision": 0, "rules": [], "reason": "Пустой словарь", "created_at": None}
    row = await db.get(ModerationLexiconRevision, revision)
    if row is None:
        raise _missing_revision()
    return _revision_projection(row)


async def create_revision(db: AsyncSession, actor_uid, payload: LexiconRevisionCreate) -> dict:
    state = await _state(db, lock=True)
    previous = (await db.execute(
        select(func.max(ModerationLexiconRevision.revision))
    )).scalar_one() or 0
    row = ModerationLexiconRevision(
        revision=previous + 1, rules=[rule.model_dump(mode="json") for rule in payload.rules],
        reason=payload.reason, created_by_account_uid=actor_uid,
    )
    db.add(row)
    await db.flush()
    db.add(ModerationLexiconAudit(
        actor_account_uid=actor_uid, action="draft_created",
        previous_revision=state.active_revision, next_revision=state.active_revision,
        previous_mode=state.mode, next_mode=state.mode,
        reason=f"draft={row.revision}; {payload.reason}",
    ))
    await db.commit()
    await db.refresh(row)
    return _revision_projection(row)


async def activate_revision(db: AsyncSession, actor_uid, payload: LexiconActivate) -> dict:
    state = await _state(db, lock=True)
    generation = (await db.execute(select(_activation_generation()))).scalar_one()
    if payload.expected_generation != generation:
        raise HTTPException(status_code=409, detail={"error_type": "lexicon_activation_conflict"})
    if payload.revision and await db.get(ModerationLexiconRevision, payload.revision) is None:
        raise _missing_revision()
    previous_revision, previous_mode = state.active_revision, state.mode
    state.active_revision = payload.revision
    state.mode = payload.mode
    state.updated_by_account_uid = actor_uid
    state.updated_at = datetime.utcnow()
    event = ModerationLexiconAudit(
        actor_account_uid=actor_uid, action="activated" if payload.mode == "shadow" else "disabled",
        previous_revision=previous_revision, next_revision=payload.revision,
        previous_mode=previous_mode, next_mode=payload.mode, reason=payload.reason,
    )
    db.add(event)
    await db.flush()
    generation = event.uid
    await db.commit()
    return {"revision": payload.revision, "mode": payload.mode,
            "activation_generation": generation, "enforced": False}


async def simulate_policy(db: AsyncSession, text: str, revision: int | None = None, rules: list | None = None, surface: str = "space_chat") -> dict:
    state = await _state(db)
    revision = state.active_revision if revision is None else revision
    row = await db.get(ModerationLexiconRevision, revision) if revision else None
    if revision and row is None:
        raise _missing_revision()
    selected = [rule.model_dump(mode="json") for rule in rules] if rules is not None else (row.rules if row else [])
    return simulate_rules(text, selected, revision=revision, mode=state.mode, surface=surface)


async def policy_audit(db: AsyncSession, limit: int = 50) -> list[dict]:
    rows = (await db.execute(
        select(ModerationLexiconAudit).order_by(ModerationLexiconAudit.uid.desc()).limit(limit)
    )).scalars().all()
    return [{
        "uid": x.uid, "action": x.action, "previous_revision": x.previous_revision,
        "next_revision": x.next_revision, "previous_mode": x.previous_mode,
        "next_mode": x.next_mode, "reason": x.reason,
        "actor_account_uid": str(x.actor_account_uid) if x.actor_account_uid else None,
        "created_at": x.created_at.isoformat(),
    } for x in rows]


async def inspect_plaintext_write(db: AsyncSession, text: str, *, surface: str, operation: str) -> None:
    """Observe user-authored plaintext before persistence/fan-out; no punitive action.

    The dictionary can currently be OFF or SHADOW only. Never inspect E2EE
    envelopes, store message bodies, or return private policy rules to callers.
    #146 must add policy-approved enforcement separately, after full-path QA.
    """
    if surface not in {"space_chat", "messenger_plaintext", "media_caption"}:
        raise ValueError("unsupported_moderation_surface")
    if operation not in {"send", "edit", "reply", "forward"}:
        raise ValueError("unsupported_moderation_operation")
    state = await _state(db)
    if state.mode != "shadow" or not state.active_revision:
        return
    from components.moderation.lexicon_matcher import MAX_TEXT_CHARS
    if len(text) > MAX_TEXT_CHARS:
        # Legacy large forwarded bodies are not censored in shadow-only mode.
        # No plaintext is emitted to application logs.
        return
    revision = await db.get(ModerationLexiconRevision, state.active_revision)
    if revision is None:
        raise HTTPException(status_code=503, detail={"error_type": "lexicon_revision_not_found"})
    result = simulate_rules(text, revision.rules, revision=state.active_revision,
                            mode="shadow", surface=surface)
    if result["matches"]:
        import logging
        logging.getLogger(__name__).info(
            "moderation_shadow_match surface=%s operation=%s revision=%s count=%d would_block=%s",
            surface, operation, state.active_revision, len(result["matches"]),
            result["would_block"],
        )


MAX_BATCH_WORK_UNITS = 1_500_000


def _compare_batch(samples, baseline_rules: list[dict], draft_rules: list[dict], *, revision: int, mode: str, surface: str) -> dict:
    """Pure aggregate QA preview; never return sample text, spans or rule IDs."""
    def counts():
        return dict(matched=0, display_changed=0, would_block=0, false_positive=0, false_negative=0)

    baseline, draft = counts(), counts()
    changed = labeled = 0
    for sample in samples:
        expected = sample.expected
        if expected != "unmarked":
            labeled += 1
        effects = []
        for rules, totals in ((baseline_rules, baseline), (draft_rules, draft)):
            result = simulate_rules(sample.text, rules, revision=revision, mode=mode, surface=surface)
            matched = bool(result["matches"])
            display_changed = result["preview"] != sample.text
            would_block = result["would_block"]
            totals["matched"] += int(matched)
            totals["display_changed"] += int(display_changed)
            totals["would_block"] += int(would_block)
            totals["false_positive"] += int(expected == "no_match" and matched)
            totals["false_negative"] += int(expected == "match" and not matched)
            effects.append((matched, display_changed, would_block))
        changed += int(effects[0] != effects[1])

    return {
        "active_revision": revision,
        "active_mode": mode,
        "surface": surface,
        "enforced": False,
        "total": len(samples),
        "labeled": labeled,
        "changed": changed,
        "unchanged": len(samples) - changed,
        "active": baseline,
        "draft": draft,
    }


async def compare_batch_policy(db: AsyncSession, payload: LexiconBatchCompare) -> dict:
    """Compare one immutable active revision with an explicit unsaved draft."""
    from starlette.concurrency import run_in_threadpool

    state = await _state(db)
    revision, mode = state.active_revision, state.mode
    if payload.expected_active_revision != revision:
        raise HTTPException(status_code=409, detail={"error_type": "lexicon_active_revision_changed"})
    baseline = await db.get(ModerationLexiconRevision, revision) if revision else None
    if revision and baseline is None:
        raise HTTPException(status_code=503, detail={"error_type": "lexicon_revision_not_found"})
    draft_rules = [rule.model_dump(mode="json") for rule in payload.rules]
    baseline_rules = baseline.rules if baseline else []
    # Bound multiplied work across the two dictionaries, not only input size.
    # Large dictionaries remain usable with smaller explicitly entered batches.
    terms = sum(1 + len(rule.get("variants", [])) + len(rule.get("exceptions", []))
                for rule in baseline_rules + draft_rules)
    if sum(len(sample.text) for sample in payload.samples) * max(1, terms) > MAX_BATCH_WORK_UNITS:
        raise HTTPException(status_code=422, detail={"error_type": "lexicon_batch_work_budget_exceeded"})
    # The same bounded matcher as the individual preview; no DB writes and no
    # access to user content. Keep synchronous CPU work off the ASGI loop.
    return await run_in_threadpool(
        _compare_batch, payload.samples, baseline_rules, draft_rules,
        revision=revision, mode=mode, surface=payload.surface,
    )

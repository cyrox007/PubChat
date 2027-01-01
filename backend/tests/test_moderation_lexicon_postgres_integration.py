import asyncio
import os
import unittest
from uuid import uuid4

from fastapi import HTTPException

from sqlalchemy import delete, select

from components.model_registry import ensure_models_registered
from components.identity.model import Account, AccountRole, PlatformPermission, PlatformRole, RolePermission
from components.moderation.lexicon_model import (
    ModerationLexiconState, ModerationLexiconRevision, ModerationLexiconAudit,
)
from components.moderation.lexicon_schemas import (
    LexiconActivate, LexiconBatchCompare, LexiconRevisionCreate, LexiconRuleInput,
)
from components.moderation.lexicon_service import (
    activate_revision, compare_batch_policy, create_revision, list_policy, get_revision,
    simulate_policy, policy_audit,
)
from database import Database


@unittest.skipUnless(
    os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1",
    "Needs migrated disposable PostgreSQL integration database",
)
class ModerationLexiconPostgresIntegration(unittest.TestCase):
    def test_draft_serialization_shadow_rollback_and_admin_permission(self):
        async def run():
            ensure_models_registered()
            admins = [uuid4(), uuid4()]
            async with Database.sessionmaker()() as db:
                state = await db.get(ModerationLexiconState, 1)
                self.assertIsNotNone(state)
                self.assertEqual(state.mode, "off")
                self.assertEqual(state.active_revision, 0)
                permission_id = (await db.execute(
                    select(PlatformPermission.id).where(PlatformPermission.name == "moderation.policy.manage")
                )).scalar_one()
                role_names = (await db.execute(
                    select(PlatformRole.name).join(RolePermission, RolePermission.role_id == PlatformRole.id)
                    .where(RolePermission.permission_id == permission_id)
                )).scalars().all()
                self.assertEqual(role_names, ["admin"])
                role_id = (await db.execute(select(PlatformRole.id).where(PlatformRole.name == "admin"))).scalar_one()
                db.add_all([Account(uid=uid) for uid in admins])
                await db.flush()
                db.add_all([AccountRole(account_uid=uid, role_id=role_id) for uid in admins])
                await db.commit()

            async def save_one(term):
                async with Database.sessionmaker()() as db:
                    return await create_revision(
                        db, None, LexiconRevisionCreate(
                            rules=[LexiconRuleInput(term=term, match_mode="token")],
                            reason="Интеграционная проверка черновика",
                        ),
                    )

            try:
                first, second = await asyncio.gather(
                    save_one("пример"), save_one("фраза")
                )
                self.assertNotEqual(first["revision"], second["revision"])
                self.assertEqual(abs(first["revision"] - second["revision"]), 1)
                async with Database.sessionmaker()() as db:
                    value = await list_policy(db)
                    self.assertEqual(value["active_revision"], 0)
                    self.assertEqual(value["active_rules"], [])
                    self.assertFalse(value["enforced"])
                    generation = value["activation_generation"]
                    initial_events = await policy_audit(db)
                    result = await simulate_policy(db, "пример", first["revision"])
                    self.assertEqual(len(result["matches"]), 1)
                    self.assertFalse(result["enforced"])
                    self.assertEqual(result["preview"], "••••••")
                    selected = await get_revision(db, first["revision"])
                    self.assertEqual(selected["rules"][0]["term"], "пример")

                async def activate(actor, revision, mode, expected):
                    async with Database.sessionmaker()() as db:
                        return await activate_revision(db, actor, LexiconActivate(
                            revision=revision, mode=mode, expected_generation=expected,
                            reason="Интеграционное решение администратора",
                        ))

                async def contender(actor, revision):
                    try:
                        return await activate(actor, revision, "shadow", generation)
                    except HTTPException as exc:
                        self.assertEqual(exc.status_code, 409)
                        self.assertEqual(exc.detail, {"error_type": "lexicon_activation_conflict"})
                        return None

                outcomes = await asyncio.gather(
                    contender(admins[0], first["revision"]),
                    contender(admins[1], second["revision"]),
                )
                winners = [item for item in outcomes if item is not None]
                self.assertEqual(len(winners), 1)
                winner = winners[0]
                async with Database.sessionmaker()() as db:
                    value = await list_policy(db)
                    events = await policy_audit(db)
                    self.assertEqual(value["activation_generation"], winner["activation_generation"])
                    self.assertEqual(len(events), len(initial_events) + 1)
                    self.assertEqual(events[0]["uid"], winner["activation_generation"])
                    self.assertEqual(events[0]["actor_account_uid"], str(admins[outcomes.index(winner)]))
                if winner["revision"] != second["revision"]:
                    winner = await activate(admins[1], second["revision"], "shadow", winner["activation_generation"])
                self.assertEqual(winner["mode"], "shadow")

                # ABA: off and back to precisely the same revision/mode. An
                # administrator with the earlier view must not disable later.
                old_generation = winner["activation_generation"]
                disabled = await activate(admins[0], second["revision"], "off", old_generation)
                enabled = await activate(admins[1], second["revision"], "shadow", disabled["activation_generation"])
                self.assertGreater(enabled["activation_generation"], old_generation)
                async with Database.sessionmaker()() as db:
                    before_refusal = await list_policy(db)
                    audit_before_refusal = await policy_audit(db)
                for mode in ("off", "shadow"):
                    with self.assertRaises(HTTPException) as stale:
                        await activate(admins[0], second["revision"], mode, old_generation)
                    self.assertEqual(stale.exception.status_code, 409)
                async with Database.sessionmaker()() as db:
                    self.assertEqual(await list_policy(db), before_refusal)
                    self.assertEqual(await policy_audit(db), audit_before_refusal)

                # Immutable draft creation is not a change to the active policy.
                await save_one("дополнительный")
                async with Database.sessionmaker()() as db:
                    self.assertEqual((await list_policy(db))["activation_generation"], enabled["activation_generation"])

                async with Database.sessionmaker()() as db:
                    value = await list_policy(db)
                    self.assertEqual(value["active_revision"], second["revision"])
                    self.assertEqual(value["active_rules"][0]["term"], "фраза")
                    events = await policy_audit(db)
                    self.assertIn("activated", {e["action"] for e in events})
                    # The same immutable active revision is compared with a draft
                    # without changing policy, audit, or stored revision data.
                    batch = await compare_batch_policy(db, LexiconBatchCompare(
                        expected_active_revision=second["revision"],
                        rules=[LexiconRuleInput(term="пример", match_mode="token")],
                        samples=[{"text": "фраза", "expected": "no_match"}, {"text": "пример", "expected": "match"}],
                    ))
                    self.assertEqual(batch["changed"], 2)
                    self.assertEqual(batch["active"]["false_positive"], 1)
                    self.assertEqual(batch["draft"]["false_positive"], 0)
                    self.assertEqual(await list_policy(db), value)
                    self.assertEqual(await policy_audit(db), events)

                async with Database.sessionmaker()() as db:
                    state = await activate_revision(
                        db, admins[0], LexiconActivate(
                            revision=first["revision"], mode="shadow",
                            expected_generation=enabled["activation_generation"],
                            reason="Откат на предыдущую ревизию",
                        ),
                    )
                    self.assertEqual(state["revision"], first["revision"])
                    original = await get_revision(db, second["revision"])
                    self.assertEqual(original["rules"][0]["term"], "фраза")
                async with Database.sessionmaker()() as db:
                    await activate_revision(
                        db, admins[1], LexiconActivate(
                            revision=0, mode="off", expected_generation=state["activation_generation"],
                            reason="Окончание интеграционного теста",
                        ),
                    )
            finally:
                async with Database.sessionmaker()() as cleanup:
                    state = await cleanup.get(ModerationLexiconState, 1, with_for_update=True)
                    state.active_revision = 0
                    state.mode = "off"
                    state.updated_by_account_uid = None
                    await cleanup.execute(delete(ModerationLexiconAudit))
                    await cleanup.execute(delete(ModerationLexiconRevision))
                    await cleanup.execute(delete(Account).where(Account.uid.in_(admins)))
                    await cleanup.commit()
                await Database.dispose()

        asyncio.run(run())

"""Synthetic aggregate-only compare contract; no actual user content."""
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from components.moderation.lexicon_schemas import LexiconBatchCompare, LexiconRuleInput
from components.moderation.lexicon_model import ModerationLexiconRevision
import components.moderation.lexicon_service as service
from database import Database
from views.moderation import lexicon_routers


def fixture_rule(term, action):
    return LexiconRuleInput(uid=uuid4(), term=term, match_mode="token", action=action)


def fixture_payload():
    rules = [fixture_rule("бета", "warn"), fixture_rule("гамма", "reject")]
    return LexiconBatchCompare(
        expected_active_revision=4,
        surface="space_chat",
        rules=rules,
        samples=[
            {"text": "альфа", "expected": "no_match"},
            {"text": "бета", "expected": "match"},
            {"text": "гамма", "expected": "unmarked"},
            {"text": "дельта", "expected": "no_match"},
        ],
    )


class LexiconBatchSchemaTests(unittest.TestCase):
    def test_strict_bounds(self):
        source = fixture_payload().model_dump(mode="json")
        for change in (
            {"samples": []},
            {"samples": [{"text": "пример"}] * 11},
            {"samples": [{"text": "a" * 161}]},
            {"samples": [{"text": "a" * 160}] * 7},
            {"samples": [{"text": "   "}]},
            {"samples": [{"text": "пример", "expected": "invalid"}]},
            {"samples": [{"text": "пример", "history": "not permitted"}]},
            {"surface": "all"},
            {"surface": "e2ee"},
            {"rules": [source["rules"][0], source["rules"][0]]},
            {"activate": True},
        ):
            with self.subTest(change=tuple(change)), self.assertRaises(ValidationError):
                LexiconBatchCompare.model_validate({**source, **change})


class LexiconBatchServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_exact_aggregate_no_text_or_mutation(self):
        active_rule = fixture_rule("альфа", "mask")
        active = SimpleNamespace(mode="shadow", active_revision=4)
        revision = SimpleNamespace(rules=[active_rule.model_dump(mode="json")])
        db = SimpleNamespace(get=AsyncMock(return_value=revision), commit=AsyncMock(), add=AsyncMock(), flush=AsyncMock())
        with patch.object(service, "_state", AsyncMock(return_value=active)):
            with self.assertNoLogs(service.__name__, level="INFO"):
                result = await service.compare_batch_policy(db, fixture_payload())
        self.assertEqual(result, {
            "active_revision": 4, "active_mode": "shadow", "surface": "space_chat",
            "enforced": False, "total": 4, "labeled": 3, "changed": 3, "unchanged": 1,
            "active": {"matched": 1, "display_changed": 1, "would_block": 0, "false_positive": 1, "false_negative": 1},
            "draft": {"matched": 2, "display_changed": 1, "would_block": 1, "false_positive": 0, "false_negative": 0},
        })
        for sample in fixture_payload().samples:
            self.assertNotIn(sample.text, json.dumps(result, ensure_ascii=False))
        self.assertNotIn(str(active_rule.uid), json.dumps(result))
        db.get.assert_awaited_once_with(ModerationLexiconRevision, 4)
        db.commit.assert_not_called()
        db.add.assert_not_called()
        db.flush.assert_not_called()
        self.assertEqual((active.active_revision, active.mode), (4, "shadow"))

    async def test_stale_revision_and_missing_snapshot_fail_closed(self):
        db = SimpleNamespace(get=AsyncMock(return_value=None))
        with patch.object(service, "_state", AsyncMock(return_value=SimpleNamespace(mode="off", active_revision=5))):
            with self.assertRaises(HTTPException) as stale:
                await service.compare_batch_policy(db, fixture_payload())
            self.assertEqual(stale.exception.status_code, 409)
            db.get.assert_not_awaited()
        with patch.object(service, "_state", AsyncMock(return_value=SimpleNamespace(mode="off", active_revision=4))):
            with self.assertRaises(HTTPException) as missing:
                await service.compare_batch_policy(db, fixture_payload())
            self.assertEqual(missing.exception.status_code, 503)

    async def test_multiplied_work_budget_rejects_before_matcher(self):
        rules = [LexiconRuleInput(
            term="слово", variants=[f"вариант{n}" for n in range(20)],
        ) for _ in range(200)]
        payload = LexiconBatchCompare(
            expected_active_revision=0,
            rules=rules,
            samples=[{"text": "a" * 100}] * 10,
        )
        with patch.object(service, "_state", AsyncMock(return_value=SimpleNamespace(mode="off", active_revision=0))):
            with patch.object(service, "simulate_rules") as matcher:
                with self.assertRaises(HTTPException) as limit:
                    await service.compare_batch_policy(SimpleNamespace(get=AsyncMock()), payload)
        self.assertEqual(limit.exception.detail, {"error_type": "lexicon_batch_work_budget_exceeded"})
        matcher.assert_not_called()

    async def test_empty_off_baseline_still_hypothetical(self):
        db = SimpleNamespace(get=AsyncMock())
        payload = fixture_payload().model_copy(update={"expected_active_revision": 0})
        with patch.object(service, "_state", AsyncMock(return_value=SimpleNamespace(mode="off", active_revision=0))):
            result = await service.compare_batch_policy(db, payload)
        self.assertEqual(result["active_mode"], "off")
        self.assertFalse(result["enforced"])
        self.assertEqual(result["active"]["matched"], 0)
        self.assertEqual(result["draft"]["matched"], 2)
        db.get.assert_not_awaited()


class LexiconBatchHTTPTests(unittest.TestCase):
    def test_same_admin_dependency_and_validated_http_contract(self):
        app = FastAPI()
        lexicon_routers.install(app)
        route = next(route for route in app.routes if route.path == "/trust-safety/v1/lexicon/compare-batch")
        self.assertTrue(any(dep.call is lexicon_routers.require_lexicon_editor for dep in route.dependant.dependencies))
        db = SimpleNamespace(get=AsyncMock(return_value=SimpleNamespace(rules=[])))

        async def fake_db():
            yield db

        async def denied():
            raise HTTPException(status_code=403, detail="forbidden")

        async def allowed():
            return SimpleNamespace(uid=uuid4())

        app.dependency_overrides[Database.session_generator] = fake_db
        app.dependency_overrides[lexicon_routers.require_lexicon_editor] = denied
        payload = fixture_payload().model_dump(mode="json")
        path = "/trust-safety/v1/lexicon/compare-batch"
        with TestClient(app) as client:
            response = client.post(path, json=payload)
            self.assertEqual(response.status_code, 403)
            db.get.assert_not_awaited()
            app.dependency_overrides[lexicon_routers.require_lexicon_editor] = allowed
            with patch.object(service, "_state", AsyncMock(return_value=SimpleNamespace(mode="off", active_revision=4))):
                response = client.post(path, json=payload)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["comparison"]["total"], 4)
                self.assertFalse(response.json()["comparison"]["enforced"])
                self.assertNotIn("альфа", response.text)
                bad = client.post(path, json={**payload, "samples": [{"text": "PRIVATE-SYNTHETIC-CANARY" * 10}]})
                self.assertEqual(bad.status_code, 422)
                self.assertEqual(bad.json(), {"detail": {"error_type": "lexicon_batch_invalid_input"}})
                self.assertNotIn("PRIVATE-SYNTHETIC-CANARY", bad.text)

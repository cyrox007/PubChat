from datetime import datetime, timezone
from types import SimpleNamespace
import unittest

from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateTable

from components.media.quota_model import AccountMediaQuota, MediaQuotaPolicy, MediaUploadReservation
from components.media.quota_service import MediaQuotaError, QuotaStatus, _finish, _validate_bytes


class MediaQuotaContractTests(unittest.TestCase):
    def test_remaining_is_zero_when_unconfigured_or_over_limit(self):
        for limit in (None, 0, 3):
            self.assertEqual(QuotaStatus(limit, 3, 2).remaining_bytes, 0)
        self.assertEqual(QuotaStatus(6, 3, 2).remaining_bytes, 1)

    def test_integer_validation_and_explicit_zero(self):
        _validate_bytes(0)
        _validate_bytes(None, optional=True)
        _validate_bytes(2**63 - 1, positive=True)
        for value in (True, -1, 2**63, 1.5, None):
            with self.subTest(value=value), self.assertRaises(ValueError):
                _validate_bytes(value)
        with self.assertRaises(ValueError):
            _validate_bytes(0, positive=True)

    def test_terminal_transition_once_and_mismatch(self):
        now = datetime.now(timezone.utc)
        for status in ("committed", "released", "expired"):
            with self.subTest(status=status):
                quota = SimpleNamespace(used_bytes=1, reserved_bytes=2)
                row = SimpleNamespace(status="pending", size_bytes=2, closed_at=None)
                _finish(quota, row, status, now)
                _finish(quota, row, "released", now)
                self.assertEqual((quota.used_bytes, quota.reserved_bytes), (3 if status == "committed" else 1, 0))
                self.assertEqual((row.status, row.closed_at), (status, now))
        quota = SimpleNamespace(used_bytes=0, reserved_bytes=1)
        row = SimpleNamespace(status="pending", size_bytes=2, closed_at=None)
        with self.assertRaises(MediaQuotaError):
            _finish(quota, row, "committed", now)
        self.assertEqual((quota.reserved_bytes, row.status), (1, "pending"))

    def test_orm_compiles_postgres_constraints_and_account_ownership(self):
        ddl = [str(CreateTable(model.__table__).compile(dialect=postgresql.dialect()))
               for model in (MediaQuotaPolicy, AccountMediaQuota, MediaUploadReservation)]
        self.assertIn("ck_media_quota_policy_singleton", ddl[0])
        self.assertIn("FOREIGN KEY(account_uid) REFERENCES accounts", ddl[1])
        self.assertIn("ck_account_media_quota_total", ddl[1])
        self.assertIn("PRIMARY KEY (account_uid, request_uid)", ddl[2])
        self.assertIn("TIMESTAMP WITH TIME ZONE", ddl[2])
        self.assertIn("ck_media_reservation_closed", ddl[2])

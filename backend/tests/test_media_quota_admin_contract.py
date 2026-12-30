import unittest

from pydantic import ValidationError

from views.admin.media_quota_routers import QuotaUpdate


class MediaQuotaAdminContractTests(unittest.TestCase):
    def test_decimal_strings_exact_and_required_revision(self):
        fields = {"expected_revision": "0", "expected_default_revision": "0"}
        for valid in (None, "0", "1", str(2**63-1)):
            self.assertEqual(QuotaUpdate(limit_bytes=valid, **fields).limit_bytes, valid)
        for invalid in (False, 1, -1, "", "-1", "1e2", "01", " 1", "1.5", str(2**63), "1\n"):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                QuotaUpdate(limit_bytes=invalid, **fields)
        for data in ({"limit_bytes": None}, {**fields}, {**fields, "limit_bytes": "1", "account_uid": "elsewhere"}):
            with self.assertRaises(ValidationError):
                QuotaUpdate(**data)

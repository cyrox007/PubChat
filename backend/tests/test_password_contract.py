import unittest
from passlib.context import CryptContext
from utils.password import hash_password, verify_password


class PasswordContractTests(unittest.TestCase):
    def test_legacy_truncation_reproduced_and_new_hash_does_not_truncate(self):
        old = CryptContext(schemes=["bcrypt"])
        for prefix in ("a"*72, "я"*36):
            original = prefix+"first"
            different = prefix+"other"
            legacy_hash = old.hash(original)
            self.assertTrue(old.verify(different, legacy_hash))
            self.assertTrue(verify_password(original, legacy_hash))
            encoded = hash_password(original)
            self.assertTrue(encoded.startswith("$bcrypt-sha256$"))
            self.assertTrue(verify_password(original, encoded))
            self.assertFalse(verify_password(different, encoded))
        password = "😀"*128
        encoded = hash_password(password)
        self.assertTrue(verify_password(password, encoded))
        self.assertFalse(verify_password(password[:-1]+"😁", encoded))

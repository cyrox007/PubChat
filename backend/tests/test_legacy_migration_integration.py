import os
import asyncio
import unittest
from uuid import UUID

import psycopg2
from passlib.context import CryptContext
from tests.legacy_migration_fixture import LEGACY_TEST_PASSWORD, SHA256_TEST_PASSWORD


OWNER_UID = UUID("11111111-1111-1111-1111-111111111111")
MEMBER_UID = UUID("22222222-2222-2222-2222-222222222222")
BANNED_UID = UUID("33333333-3333-3333-3333-333333333333")
ROOM_UID = UUID("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")


def as_uuid(value) -> UUID:
    return value if isinstance(value, UUID) else UUID(str(value))


def connection_kwargs() -> dict:
    return {
        "host": os.getenv("DB_HOST", "127.0.0.1"),
        "port": int(os.getenv("DB_PORT", "5432")),
        "dbname": os.getenv("PUBCHAT_LEGACY_DB_NAME", "chat_legacy_ci"),
        "user": os.getenv("DB_USER", "postgres"),
        "password": os.getenv("DB_PASSWORD", "postgres"),
    }


@unittest.skipUnless(
    os.getenv("PUBCHAT_LEGACY_MIGRATION_INTEGRATION") == "1",
    "Legacy migration rehearsal environment is not enabled",
)
class LegacyMigrationIntegrationTests(unittest.TestCase):
    def test_identity_and_space_backfill_preserves_semantics(self):
        with psycopg2.connect(**connection_kwargs()) as connection:
            with connection.cursor() as cursor:
                cursor.execute("SELECT count(*) FROM accounts")
                self.assertEqual(cursor.fetchone()[0], 3)

                cursor.execute(
                    "SELECT legacy_user_uid, status FROM accounts WHERE uid = %s::uuid",
                    (str(OWNER_UID),),
                )
                legacy_user_uid, status = cursor.fetchone()
                self.assertEqual((as_uuid(legacy_user_uid), status), (OWNER_UID, "active"))

                cursor.execute(
                    "SELECT account_uid, handle, display_name, is_primary FROM personas WHERE uid = %s::uuid",
                    (str(OWNER_UID),),
                )
                account_uid, handle, display_name, is_primary = cursor.fetchone()
                self.assertEqual(as_uuid(account_uid), OWNER_UID)
                self.assertEqual(handle, "legacy_owner")
                self.assertEqual(display_name, "Alex Owner")
                self.assertTrue(is_primary)

                cursor.execute(
                    """
                    SELECT kind, value_normalized, secret_hash, is_primary
                    FROM credentials
                    WHERE account_uid = %s::uuid
                    ORDER BY kind
                    """,
                    (str(OWNER_UID),),
                )
                credentials = {row[0]: row[1:] for row in cursor.fetchall()}
                self.assertEqual(credentials["email"][0], "owner@example.com")
                self.assertEqual(credentials["phone"][0], "+491701234567")
                cursor.execute("SELECT hashed_password FROM users WHERE uid=%s::uuid", (str(OWNER_UID),))
                owner_hash = cursor.fetchone()[0]
                self.assertTrue(credentials["password"][1] == owner_hash)
                self.assertTrue(CryptContext(schemes=["bcrypt"]).verify(LEGACY_TEST_PASSWORD, owner_hash))
                self.assertTrue(credentials["password"][2])

                cursor.execute(
                    """
                    SELECT pr.name
                    FROM account_roles ar
                    JOIN platform_roles pr ON pr.id = ar.role_id
                    WHERE ar.account_uid = %s::uuid
                    """,
                    (str(OWNER_UID),),
                )
                self.assertEqual(cursor.fetchone()[0], "admin")

                cursor.execute(
                    "SELECT visibility, join_policy, purpose FROM space_settings WHERE room_uid = %s::uuid",
                    (str(ROOM_UID),),
                )
                self.assertEqual(cursor.fetchone(), ("public", "open", "community"))

                cursor.execute(
                    """
                    SELECT account_uid, role, status
                    FROM space_memberships
                    WHERE room_uid = %s::uuid
                    ORDER BY account_uid
                    """,
                    (str(ROOM_UID),),
                )
                memberships = {
                    as_uuid(account_uid): (role, status)
                    for account_uid, role, status in cursor.fetchall()
                }
                self.assertEqual(memberships[OWNER_UID], ("owner", "active"))
                self.assertEqual(memberships[MEMBER_UID], ("moderator", "active"))
                self.assertNotIn(BANNED_UID, memberships)

                cursor.execute(
                    "SELECT label FROM space_tags WHERE room_uid = %s::uuid ORDER BY label",
                    (str(ROOM_UID),),
                )
                self.assertEqual({row[0] for row in cursor.fetchall()}, {"Кино", "игры"})

                cursor.execute("SELECT version_num FROM alembic_version")
                self.assertTrue(cursor.fetchone()[0])


    def test_r24_historical_migrated_hashes_authorize_in_both_apis(self):
        from unittest.mock import patch
        import httpx
        from app import app
        from database import Database
        from settings import config
        target = connection_kwargs()["dbname"]
        self.assertIn(target, ("chat_legacy_ci","chat_restore_ci"))
        passwords = CryptContext(schemes=["bcrypt_sha256","bcrypt"], deprecated="auto")
        cases = ((OWNER_UID, "legacy_owner", LEGACY_TEST_PASSWORD, "bcrypt"),
                 (MEMBER_UID, "legacy_member", SHA256_TEST_PASSWORD, "bcrypt_sha256"))

        def hashes():
            with psycopg2.connect(**connection_kwargs()) as db:
                with db.cursor() as cur:
                    cur.execute("""SELECT u.uid,u.hashed_password,c.secret_hash
                        FROM users u JOIN accounts a ON a.legacy_user_uid=u.uid
                        JOIN credentials c ON c.account_uid=a.uid AND c.kind='password'
                        WHERE u.uid IN (%s::uuid,%s::uuid)""", (str(OWNER_UID),str(MEMBER_UID)))
                    return {as_uuid(uid):(legacy,canonical) for uid,legacy,canonical in cur.fetchall()}
        original = hashes()
        for uid,handle,password,scheme in cases:
            legacy,canonical=original[uid]
            self.assertTrue(legacy==canonical,"migration must copy the exact hash")
            self.assertEqual(passwords.identify(legacy),scheme)
            self.assertTrue(passwords.verify(password,legacy))

        async def exercise():
            # The prior fixture deliberately seeded a separate database BEFORE
            # alembic upgrade. Actual legacy and v2 HTTP auth now exercise the
            # resulting migrated data, repeated on the restored copy.
            with patch.object(config,"DB_NAME",target), patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
                try:
                    for index,(uid,handle,password,scheme) in enumerate(cases):
                        peer="192.0.2."+str(190+index+(2 if target=="chat_restore_ci" else 0))
                        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,34567)),
                                                     base_url="http://test") as client:
                            headers={"X-CSRF-Token":(await client.get("/csrf/get")).json()["csrf_token"]}
                            for path in ("/users/login","/identity/v2/login"):
                                reply=await client.post(path,json={"identifier":handle,"password":password},headers=headers)
                                self.assertEqual(reply.status_code,200)
                                self.assertEqual(reply.json()["user"]["uid"],str(uid))
                                self.assertTrue(reply.json().get("access_token"))
                                self.assertTrue(reply.cookies.get("refresh_token"))
                            print(f"R24_MIGRATION_LOGIN_PASS db={target} scheme={scheme} endpoints=2",flush=True)
                finally:
                    await Database.dispose()
        asyncio.run(exercise())
        current=hashes()
        self.assertTrue(current==original,"login or rollback writer must not rewrite historical hashes")


if __name__ == "__main__":
    unittest.main()

import asyncio
import os
import unittest
from uuid import UUID, uuid4

import httpx
from sqlalchemy import select, update

from app import app
from components.identity.model import AccountRole, Credential, IdentitySession, Persona
from components.moderation.model import PlatformRestrictionAuditEvent
from components.user.model import User
from database import Database


@unittest.skipUnless(os.getenv('PUBCHAT_POSTGRES_INTEGRATION') == '1', 'PostgreSQL integration environment is not enabled')
class AdminAccountManagementPostgresTests(unittest.TestCase):
    def test_real_http_canonical_edit_and_audited_block_revoke(self):
        async def run():
            transport = httpx.ASGITransport(app=app, client=('192.0.2.77', 34567))
            suffix = uuid4().hex[:12]
            async with httpx.AsyncClient(transport=transport, base_url='https://test') as client:
                csrf = (await client.get('/csrf/get')).json()['csrf_token']
                async def register(label):
                    result = await client.post('/identity/v2/register', headers={'X-CSRF-Token': csrf}, json={'handle': f'{label}{suffix}', 'password': 'synthetic-password-admin', 'display_name': label})
                    self.assertEqual(result.status_code, 201)
                    body = result.json()
                    return UUID(body['account']['uid']), {'Authorization': f"Bearer {body['access_token']}", 'X-CSRF-Token': csrf}
                actor, admin_h = await register('adminfixture')
                peer, _ = await register('peerfixture')
                target, user_h = await register('targetfixture')
                async with Database.sessionmaker()() as db:
                    await db.execute(update(AccountRole).where(AccountRole.account_uid.in_([actor, peer])).values(role_id=3))
                    initial = await db.scalar(select(Credential.secret_hash).where(Credential.account_uid == target, Credential.kind == 'password'))
                    initial_handle = (await db.scalar(select(Persona.handle).where(Persona.account_uid == target, Persona.is_primary.is_(True))))
                    await db.commit()
                path = f'/admin/users/{target}'
                self.assertEqual((await client.get(path+'/overview', headers=user_h)).status_code, 403)
                self.assertEqual((await client.put(path, headers=user_h, json={'data': {'display_name': 'Forbidden'}})).status_code, 403)
                overview = await client.get(path+'/overview', headers=admin_h)
                self.assertEqual(overview.status_code, 200, overview.text)
                self.assertTrue(overview.json()['user']['can_manage'])
                self.assertEqual(overview.json()['user']['persona']['display_name'], 'targetfixture')
                for invalid in ({'hashed_password': 'forged'}, {'is_active': False}, {'global_role': 'admin'}, {'email': 'new@example.test'}, {'username': 'changed'}, {'display_name': '   '}):
                    result = await client.put(path, headers=admin_h, json={'data': invalid})
                    self.assertEqual(result.status_code, 422, result.text)
                for uid in (actor, peer):
                    result = await client.put(f'/admin/users/{uid}', headers=admin_h, json={'data': {'display_name': 'Forbidden'}})
                    self.assertIn(result.status_code, [403, 409], result.text)
                edited = await client.put(path, headers=admin_h, json={'data': {'display_name': 'Canonical display', 'bio': 'Fixture bio', 'city': 'Fixture city', 'country': 'Fixture country'}})
                self.assertEqual(edited.status_code, 200, edited.text)
                self.assertEqual(edited.json()['user']['persona']['display_name'], 'Canonical display')
                self.assertNotIn('hashed_password', edited.json()['user'])
                async with Database.sessionmaker()() as db:
                    persona = await db.scalar(select(Persona).where(Persona.account_uid == target, Persona.is_primary.is_(True)))
                    user = await db.scalar(select(User).where(User.uid == target))
                    self.assertEqual((persona.display_name, persona.handle, user.username, user.bio, user.city, user.country), ('Canonical display', initial_handle, initial_handle, 'Fixture bio', 'Fixture city', 'Fixture country'))
                    self.assertEqual(await db.scalar(select(Credential.secret_hash).where(Credential.account_uid == target, Credential.kind == 'password')), initial)
                    self.assertTrue(user.is_active)
                search = await client.get('/admin/users', params={'search': 'Canonical display'}, headers=admin_h)
                self.assertEqual(search.status_code, 200, search.text)
                self.assertIn(str(target), [row['uid'] for row in search.json()['users']])
                restriction = {'target_account_uid': str(target), 'capability': 'account.access', 'scope_type': 'platform', 'reason_code': 'admin_action', 'public_explanation': 'Synthetic temporary restriction', 'duration_minutes': 60}
                self.assertEqual((await client.post('/trust-safety/v1/restrictions', headers=user_h, json=restriction)).status_code, 403)
                blocked = await client.post('/trust-safety/v1/restrictions', headers=admin_h, json=restriction)
                self.assertEqual(blocked.status_code, 201, blocked.text)
                rid = blocked.json()['restriction']['uid']
                self.assertEqual((await client.get(path+'/overview', headers=admin_h)).json()['user']['account_access']['uid'], rid)
                inactive = await client.get('/admin/users', params={'search': 'Canonical display', 'is_active': False}, headers=admin_h)
                self.assertEqual(inactive.status_code, 200, inactive.text)
                item = next(row for row in inactive.json()['users'] if row['uid'] == str(target))
                self.assertTrue(item['account_access_blocked']); self.assertFalse(item['is_active'])
                self.assertNotEqual((await client.get('/identity/v2/personas', headers=user_h)).status_code, 200)
                revoke = await client.post(f'/trust-safety/v1/restrictions/{rid}/revoke', headers=admin_h, json={'reason': 'Synthetic restoration'})
                self.assertEqual(revoke.status_code, 200, revoke.text)
                access = (await client.get(path+'/overview', headers=admin_h)).json()['user']
                self.assertIsNone(access['account_access']); self.assertTrue(access['is_active'])
                async with Database.sessionmaker()() as db:
                    audit = (await db.execute(select(PlatformRestrictionAuditEvent.event_type).where(PlatformRestrictionAuditEvent.restriction_uid == UUID(rid)))).scalars().all()
                    self.assertCountEqual(audit, ['restriction_issued', 'restriction_revoked'])
                    self.assertTrue((await db.scalar(select(User).where(User.uid == target))).is_active)
                    sessions = (await db.execute(select(IdentitySession).where(IdentitySession.account_uid == target))).scalars().all()
                    self.assertTrue(sessions and all(item.revoked_at is not None for item in sessions))
        async def case():
            try:
                await run()
            finally:
                await Database.dispose()
        asyncio.run(case())

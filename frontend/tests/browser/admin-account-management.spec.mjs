import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const backend = fileURLToPath(new URL('../../../backend/', import.meta.url));
const password = 'BrowserGate-2026!';

async function register(page, prefix) {
  const handle = (prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)).slice(0, 30);
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill(handle);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Пароль', { exact: true }).fill(password);
  await page.getByLabel('Повторите пароль').fill(password);
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page).toHaveURL(/\/$/);
  const uid = await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccount.uid);
  return { uid, handle };
}

// Only the freshly registered browser fixture gains a real DB-backed admin
// role, never a forged browser-store role or a production account.
function setFixtureRole(uid, handle, baseURL, roleId) {
  if (!baseURL.startsWith('http://127.0.0.1:') || process.env.DB_NAME !== 'chat_browser_ci' || process.env.DB_HOST !== '127.0.0.1' || !handle.startsWith('pwadmin')) throw Error('Refusing to seed a role outside the isolated browser CI database');
  execFileSync('python', ['-c', `
import asyncio, sys
from uuid import UUID
from sqlalchemy import select, update
from components.model_registry import ensure_models_registered
from components.identity.model import AccountRole, Persona
from database import Database
async def run():
    ensure_models_registered()
    uid, handle, role = UUID(sys.argv[1]), sys.argv[2], int(sys.argv[3])
    assert role in (1, 3)
    async with Database.sessionmaker()() as db:
        persona = await db.scalar(select(Persona).where(Persona.account_uid == uid, Persona.handle == handle, Persona.is_primary.is_(True)))
        assert persona is not None and handle.startswith('pwadmin')
        result = await db.execute(update(AccountRole).where(AccountRole.account_uid == uid, AccountRole.role_id == (1 if role == 3 else 3)).values(role_id=role))
        assert result.rowcount == 1
        await db.commit()
    await Database.dispose()
asyncio.run(run())
`, uid, handle, String(roleId)], { cwd: backend, stdio: 'pipe' });
}

test('real admin can open a Space member, edit public metadata and block/unblock the account', async ({ browser, page, context, baseURL }) => {
  test.setTimeout(120_000);
  const targetContext = await browser.newContext({ baseURL });
  const targetPage = await targetContext.newPage();
  let promoted = null;
  try {
    const target = await register(targetPage, 'pwtarget');
    const admin = await register(page, 'pwadmin');
    setFixtureRole(admin.uid, admin.handle, baseURL, 3);
    promoted = admin;
    await page.reload();
    await expect.poll(() => page.evaluate(() => document.querySelector('#app')?.__vue_app__?.config.globalProperties.$store.getters.getUser?.global_role)).toBe('admin');

    // Space belongs to the lower-authority target; platform admin is only a
    // normal local member, so local kick/ban controls must not be granted.
    await targetPage.getByRole('button', { name: 'Создать пространство' }).first().click();
    const space = `Admin fixture ${target.handle}`;
    await targetPage.getByLabel('Название').fill(space);
    await targetPage.getByRole('dialog', { name: 'Создать пространство' }).getByRole('button', { name: 'Создать пространство' }).click();
    await expect(targetPage).toHaveURL(/\/spaces\/[^/]+$/);
    await page.goto(targetPage.url());
    await expect(page.getByRole('heading', { name: space })).toBeVisible();
    const panel = page.getByRole('complementary', { name: 'Информация о пространстве' });
    const panelToggle = page.getByRole('button', { name: 'Открыть информацию о пространстве' });
    if (await panelToggle.getAttribute('aria-expanded') === 'false') await panelToggle.click();
    await expect(panel).toBeVisible();
    await panel.getByRole('tab', { name: /Люди/ }).click();
    const member = panel.locator('.person-row').filter({ hasText: target.handle });
    await member.getByRole('button', { name: 'Действия с участником' }).click();
    await expect(member.getByRole('button', { name: 'Удалить из пространства' })).toHaveCount(0);
    await member.getByRole('button', { name: 'Управление аккаунтом' }).click();
    await expect(page).toHaveURL(new RegExp(`/admin/profile/${target.uid}$`));
    await expect(page.getByRole('heading', { name: target.handle, exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Редактировать' }).click();
    const editedName = `Edited ${target.handle}`;
    await page.getByLabel('Отображаемое имя').fill(editedName);
    await page.getByLabel('Биография').fill('Synthetic public bio');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByRole('heading', { name: editedName })).toBeVisible();
    await expect(page.getByText('Synthetic public bio', { exact: true })).toBeVisible();
    await page.getByLabel('Причина блокировки').fill('Synthetic moderation restriction');
    const blockButton = page.getByRole('button', { name: 'Заблокировать аккаунт' });
    await expect(blockButton).toBeVisible();
    expect((await blockButton.boundingBox()).width).toBeGreaterThan(100);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Заблокировать аккаунт' }).click();
    await expect(page.getByText('Заблокирован', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Заблокировать аккаунт' })).toHaveCount(0);
    await expect(page.getByText('Synthetic moderation restriction', { exact: true })).toBeVisible();

    // The target's old session is actually revoked, not merely a badge.
    await targetPage.reload();
    await expect(targetPage).toHaveURL(/\/login$/);
    await page.getByLabel('Причина снятия блокировки').fill('Synthetic restoration');
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Снять блокировку' }).click();
    await expect(page.getByText('Аккаунт активен.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Снять блокировку' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Заблокировать аккаунт' })).toBeVisible();

    // Existing admin list uses canonical public name and current access state.
    await page.goto('/admin/profiles');
    await page.getByPlaceholder('Имя, email, телефон или UUID').fill(editedName);
    const row = page.locator('.admin-users').getByText(editedName, { exact: true }).filter({ visible: true });
    await expect(row.first()).toBeVisible();
    // Ordinary user cannot access administration, even when URL is known.
    await targetPage.getByPlaceholder('@handle или email').fill(target.handle);
    await targetPage.getByPlaceholder('Ваш пароль').fill(password);
    await targetPage.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(targetPage).toHaveURL(/\/$/);
    await targetPage.goto(`/admin/profile/${admin.uid}`);
    await expect(targetPage).toHaveURL(/\/$/);
  } finally {
    try { if (promoted) setFixtureRole(promoted.uid, promoted.handle, baseURL, 1); }
    finally { await targetContext.close(); }
  }
});

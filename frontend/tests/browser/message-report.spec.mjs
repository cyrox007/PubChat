import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('Space and encrypted DM report only the selected source and explicit comment', async ({ page, context }) => {
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated transport test'));
  });
  const requests = [];
  await context.route(url => url.pathname.endsWith('/trust-safety/v1/reports'), async route => {
    requests.push(route.request().postDataJSON());
    const status = requests.length === 1 ? 429 : 201;
    await route.fulfill({ status, json: status === 429
      ? { detail: { error_type: 'trust_safety_report_rate_limited' } }
      : { status: 'ok', report: { uid: 'report-fixture', deduplicated: requests.length === 2 } } });
  });
  await page.goto('/registration');
  const handle = 'pwreport' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await page.getByLabel('Как вас называть?').fill('Report fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('button', { name: 'Создать пространство' }).first().click();
  await page.getByLabel('Название').fill('Report fixture ' + handle);
  await page.getByRole('dialog', { name: 'Создать пространство' }).getByRole('button', { name: 'Создать пространство' }).click();
  await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
  await expect(page.getByPlaceholder('Сообщение', { exact: true })).toBeEnabled();

  const addMessage = async (surface, content, own, encrypted = false) => {
    const uid = crypto.randomUUID();
    await page.evaluate(({ surface, uid, content, own, encrypted }) => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      const message = {
        uid, frontId: uid, content, content_type: 'text', status: 'sent',
        isCurrentUser: own, encrypted, is_read: true,
        sender: { uid: own ? store.getters.getUser.uid : '00000000-0000-4000-8000-000000000001', name: 'Fixture' },
        media_metadata: { fixture: 'METADATA-CANARY' }, created_at: new Date().toISOString(),
      };
      if (surface === 'dm') {
        store.commit('messenger/SET_ACTIVE_DIALOG', 'fixture-peer');
        store.commit('messenger/ADD_MESSAGE', { userId: 'fixture-peer', message });
      } else store.commit('chat/addMessage', message);
    }, { surface, uid, content, own, encrypted });
    return uid;
  };
  const dialog = page.getByRole('dialog', { name: 'Пожаловаться на сообщение' });
  const openActions = async content => {
    const row = page.locator('.message').filter({ hasText: content });
    await row.getByRole('button', { name: 'Действия с сообщением' }).click();
    return row;
  };
  const own = 'Own synthetic message';
  await addMessage('room', own, true);
  let row = await openActions(own);
  await expect(page.locator('.message-actions__menu')).toBeVisible();
  await expect(page.locator('.message-actions__menu').getByRole('button', { name: 'Пожаловаться' })).toHaveCount(0);
  await row.getByRole('button', { name: 'Действия с сообщением' }).click();

  const roomUid = await addMessage('room', 'Space synthetic message', false);
  row = await openActions('Space synthetic message');
  await page.locator('.message-actions__menu').getByRole('button', { name: 'Пожаловаться' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Отмена' }).click();
  await expect(dialog).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await row.getByRole('button', { name: 'Действия с сообщением' }).click();
  await page.locator('.message-actions__menu').getByRole('button', { name: 'Пожаловаться' }).click();
  await dialog.getByLabel('Причина').selectOption('privacy');
  await dialog.getByLabel('Комментарий (необязательно)').fill('Explicit fixture comment');
  await dialog.getByRole('button', { name: 'Отправить' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Слишком много новых жалоб. Попробуйте позже.');
  await expect(dialog.getByLabel('Комментарий (необязательно)')).toHaveValue('Explicit fixture comment');
  await dialog.getByRole('button', { name: 'Отправить' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByRole('status')).toHaveText('Эта жалоба уже зарегистрирована');
  const expected = { source_type: 'space_message', source_uid: roomUid, category: 'privacy', description: 'Explicit fixture comment' };
  expect(requests).toEqual([expected, expected]);

  // On mobile, the full-screen Space intentionally hides global navigation.
  // Use the real back action before navigating to Messenger, just as a user would.
  const backToSpaces = page.getByRole('button', { name: 'Назад к пространствам' });
  if (await backToSpaces.isVisible()) {
    await backToSpaces.click();
    await expect(page).toHaveURL(/\/$/);
  }
  await page.locator('a[href="/messenger"]:visible').first().click();
  await expect(page).toHaveURL(/\/messenger$/);
  await expect(page.locator('.dm-shell')).toBeVisible();
  const dmUid = await addMessage('dm', 'DECRYPTED-CANARY', false, true);
  row = await openActions('DECRYPTED-CANARY');
  await page.locator('.message-actions__menu').getByRole('button', { name: 'Пожаловаться' }).click();
  await expect(dialog).toContainText('Расшифрованный текст и ключи не отправляются');
  await expect(dialog).not.toContainText('DECRYPTED-CANARY');
  await dialog.getByRole('button', { name: 'Отправить' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByRole('status')).toHaveText('Жалоба отправлена');
  expect(requests[2]).toEqual({ source_type: 'messenger_message', source_uid: dmUid, category: 'harassment', description: null });
  expect(requests).toHaveLength(3);
});

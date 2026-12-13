import { test, expect } from '@playwright/test';
import { useFixtureSession } from '../e2e-session';

test('admin can close and reopen public registration without disabling login', async ({
  page,
  browser,
}) => {
  await useFixtureSession(page);
  await page.goto('/#/settings');
  const search = page.getByRole('searchbox', { name: '搜索设置' });
  await search.fill('无匹配的项目');
  await expect(page.getByText('未找到匹配的设置')).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await search.fill('公开注册');
  await search.press('Enter');
  await expect(page).toHaveURL(/#\/settings\/users$/);
  await expect(search).toHaveValue('');
  await expect(page.getByRole('button', { name: '用户管理', exact: true })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
  const visitor = await browser.newPage();
  try {
    await page.getByRole('button', { name: '关闭注册' }).click();
    await expect(page.getByRole('button', { name: '开放注册' })).toBeVisible();
    await visitor.goto(page.url().split('#')[0]);
    await expect(visitor.getByText(/公开注册已关闭/)).toBeVisible();
    await expect(visitor.getByRole('button', { name: /立即注册/ })).toHaveCount(0);
    await expect(visitor.getByRole('button', { name: '进入工作区' })).toBeVisible();
    await page.getByRole('button', { name: '开放注册' }).click();
    await expect(page.getByRole('button', { name: '关闭注册' })).toBeVisible();
    await visitor.reload();
    await expect(visitor.getByRole('button', { name: /立即注册/ })).toBeVisible();
  } finally {
    await page.request.patch('/api/admin/registration', { data: { enabled: true } });
    await visitor.close();
  }
});

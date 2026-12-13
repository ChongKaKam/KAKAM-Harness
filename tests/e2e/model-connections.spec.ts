import { test, expect } from '@playwright/test';
import { useFixtureSession } from '../e2e-session';
import { fontSizes } from '../../src/shared/typography';

test('Astra preset is opt in, editable, searchable and scoped to the current account', async ({
  page,
}, info) => {
  await useFixtureSession(page);
  const sourceName = 'Astra fixture ' + info.project.name;
  const { id: providerId } = await (
    await page.request.post('/api/admin/providers', {
      data: { name: sourceName, baseUrl: 'http://127.0.0.1:3211/v1', apiMode: 'responses' },
    })
  ).json();
  const { user } = await (await page.request.get('/api/auth/me')).json();
  const writes: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/admin\/models/.test(req.url())) writes.push(req.url());
  });
  try {
    await page.goto('/#/settings/models');
    await page.getByRole('button', { name: /模型管理与授权/ }).click();
    await page.getByRole('button', { name: '添加模型', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '添加白名单模型' });
    await dialog.locator('[name=providerId]').selectOption(providerId);
    const preset = dialog.getByRole('button', { name: '填入 GPT-6.3 Astra 预设' });
    await dialog.locator('[name=name]').fill('other-model');
    await expect(preset).toHaveCount(0);
    await dialog.locator('[name=name]').clear();
    await preset.click();
    await expect(dialog.locator('[name=name]')).toHaveValue('gpt-6.3-astra');
    await expect(dialog.locator('[name=label]')).toHaveValue('GPT-6.3 Astra');
    await expect(dialog.locator('[name=contextWindowTokens]')).toHaveValue('1050000');
    await expect(dialog.locator('[name=maxOutputTokens]')).toHaveValue('128000');
    await expect(dialog.locator('[name=toolCalling]')).toBeChecked();
    await expect(dialog.locator('[name=vision]')).toBeChecked();
    await dialog.locator('[name=maxOutputTokens]').fill('64000');
    expect(writes).toHaveLength(0);
    await dialog.getByRole('button', { name: '保存模型' }).click();
    await expect(dialog).not.toBeVisible();
    expect(writes).toHaveLength(1);
    await page.goto('/#/chat');
    const trigger = page.getByRole('button', { name: /^模型与思考程度：/ });
    await trigger.click();
    await page.getByRole('button', { name: '选择模型', exact: true }).click();
    const search = page.getByRole('searchbox', { name: '搜索模型' });
    await search.fill('工具');
    const result = page.getByRole('radio', { name: 'GPT-6.3 Astra · ' + sourceName });
    await expect(result).toContainText(/输出 64,?000/);
    await search.fill(sourceName);
    await search.press('ArrowDown');
    await expect(result).toBeFocused();
    await result.press('ArrowUp');
    await expect(search).toBeFocused();
    await search.press('Enter');
    await expect(page.getByRole('button', { name: '选择模型', exact: true })).toContainText(
      'GPT-6.3 Astra',
    );
    await page.keyboard.press('Escape');
    await expect(trigger).toContainText('GPT-6.3 Astra');
    const stored = await page.evaluate(
      (uid) => [localStorage.getItem('drift:model:' + uid), localStorage.getItem('kh:model')],
      user.id,
    );
    expect(stored[0]).toBeTruthy();
    expect(stored[1]).toBeNull();
    await page.reload();
    await expect(trigger).toContainText('GPT-6.3 Astra');
    expect(writes).toHaveLength(1);
  } finally {
    await page.request.delete('/api/admin/providers/' + providerId);
  }
});

test('switching protocols keeps Max on Astra and excludes it on Gemini', async ({ page }) => {
  await useFixtureSession(page);
  const common = { kind: 'llm', enabled: true, toolCalling: true, vision: true };
  await page.route('**/api/models', (route) =>
    route.fulfill({
      json: [
        {
          ...common,
          id: 'astra',
          label: 'GPT-6.3 Astra',
          name: 'gpt-6.3-astra',
          apiMode: 'responses',
          providerName: 'OpenAI',
        },
        {
          ...common,
          id: 'gemini',
          label: 'Gemini',
          name: 'gemini-fixture',
          apiMode: 'gemini-interactions',
          providerName: 'AI Studio',
        },
      ],
    }),
  );
  await page.goto('/#/chat');
  await page.getByRole('button', { name: /^模型与思考程度：/ }).click();
  const max = page.getByRole('button', { name: '思考程度 Max' });
  const slider = page.getByRole('slider', { name: '思考程度' });
  const change = async (terms: string) => {
    await page.getByRole('button', { name: '选择模型', exact: true }).click();
    const search = page.getByRole('searchbox', { name: '搜索模型' });
    await search.fill(terms);
    await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(search).toBeVisible();
    await search.press('Enter');
  };
  await max.click();
  await change('Gemini 工具');
  await expect(max).toHaveCount(0);
  await expect(slider).toHaveValue('0');
  await page.getByRole('button', { name: '思考程度 High', exact: true }).click();
  await change('Astra 图片');
  await expect(max).toHaveAttribute('aria-pressed', 'true');
  await change('AI Studio');
  await expect(slider).toHaveValue('3');
});

test('administrator can verify both tool rounds on the saved model', async ({ page }, info) => {
  await useFixtureSession(page);
  const { id: providerId } = await (
    await page.request.post('/api/admin/providers', {
      data: {
        name: `Tool probe ${info.project.name}`,
        baseUrl: 'http://127.0.0.1:3211/v1',
        apiMode: 'responses',
      },
    })
  ).json();
  try {
    const { id } = await (
      await page.request.post('/api/admin/models', {
        data: { providerId, name: 'probe-success', label: 'Tool probe', toolCalling: true },
      })
    ).json();
    await page.goto('/#/settings/models');
    await page.getByRole('button', { name: /模型管理与授权/ }).click();
    await page
      .locator(`[data-model-id="${id}"]`)
      .getByRole('button', { name: '管理', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/最多发起两次模型请求/)).toBeVisible();
    await dialog.getByRole('button', { name: '测试工具调用' }).click();
    const result = dialog.locator('.models-probe-result');
    await expect(result).toContainText('工具测试通过');
    await expect(result.getByRole('listitem')).toHaveText([
      '请求只读工具 · 通过 · Token 10',
      '引用工具结果 · 通过 · Token 20',
    ]);
  } finally {
    await page.request.delete(`/api/admin/providers/${providerId}`);
  }
});

test('compact sources, draft discovery and per-model diagnostics fit themes and font sizes', async ({
  page,
}, info) => {
  await useFixtureSession(page);
  const sourceName = `Connections ${info.project.name}`;
  const provider = await (
    await page.request.post('/api/admin/providers', {
      data: {
        name: sourceName,
        baseUrl: 'http://127.0.0.1:3211/v1',
        apiKey: 'fixture',
        apiMode: 'responses',
        platformUrl: 'https://console.example.test',
      },
    })
  ).json();
  const model = await (
    await page.request.post('/api/admin/models', {
      data: {
        providerId: provider.id,
        name: 'test-vision',
        label: sourceName,
      },
    })
  ).json();
  try {
    await page.goto('/#/settings/models');
    const card = page.locator('.models-provider-card').filter({ hasText: sourceName });
    await expect(card.getByText('模型列表正常')).toBeVisible();
    await card.getByRole('button', { name: `编辑 ${sourceName}` }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: '测试连通性' })).toHaveCount(0);
    await expect(dialog.locator('optgroup[label="Harness 对话"] option')).toHaveText([
      'Responses · /responses',
      'Anthropic Messages · /messages',
      'Gemini Interactions · /interactions',
    ]);
    await expect(dialog.locator('optgroup[label="辅助决策"] option')).toHaveText([
      'Jev 决策 · /systemone',
    ]);
    await dialog.getByRole('button', { name: '探测模型' }).click();
    await expect(dialog.getByRole('status')).toContainText('发现 6 个模型');
    await expect(dialog.getByRole('list', { name: '探测到的模型' })).toContainText('test-vision');
    // Changing the protocol invalidates the old discovery. Cancellation does not persist the draft.
    await dialog.getByLabel('响应模式').selectOption('anthropic-messages');
    await expect(dialog.getByRole('list', { name: '探测到的模型' })).toHaveCount(0);
    await dialog.getByRole('button', { name: '探测模型' }).click();
    await expect(dialog.getByRole('status')).toContainText('发现 2 个模型');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await expect(card).toContainText('Responses');

    for (const theme of ['light', 'dark']) {
      await page.request.patch('/api/preferences', { data: { theme, assistantIcon: null } });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      for (const size of fontSizes) {
        await page.evaluate(
          (scale) => document.documentElement.style.setProperty('--font-scale', String(scale)),
          size.scale,
        );
        await card.scrollIntoViewIfNeeded();
        const box = (await card.boundingBox())!;
        expect(box.height).toBeLessThan(info.project.name === 'desktop' ? 160 : 260);
        expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        if (size.id === 'standard')
          await page.screenshot({
            path: `test-results/compact-sources-${theme}-${info.project.name}.png`,
          });
        await page.getByRole('button', { name: /模型管理与授权/ }).click();
        await page
          .locator(`[data-model-id="${model.id}"]`)
          .getByRole('button', { name: '管理', exact: true })
          .click();
        await dialog.getByLabel('测试思考程度').selectOption('low');
        await dialog.getByRole('button', { name: '测试连通性' }).click();
        await expect(dialog.locator('.models-probe-result')).toContainText('连接成功 · Responses');
        await expect(dialog.locator('.models-probe-metrics dd')).toHaveText([
          /\d+ ms/,
          /\d+ ms/,
          '3',
          '65',
        ]);
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        if (size.id === 'large')
          await page.screenshot({
            path: `test-results/model-probe-${theme}-${info.project.name}.png`,
          });
        await dialog.getByRole('button', { name: '关闭', exact: true }).click();
        await page.getByRole('button', { name: /^模型来源/ }).click();
      }
    }
    await card.getByRole('button', { name: `编辑 ${sourceName}` }).click();
    await page.route('**/api/admin/providers/discover', (route) =>
      route.fulfill({ json: { models: [] } }),
    );
    await dialog.getByRole('button', { name: '探测模型' }).click();
    await expect(dialog.getByRole('status')).toContainText('手动添加模型');
    await page.unroute('**/api/admin/providers/discover');
    await page.route('**/api/admin/providers/discover', (route) =>
      route.fulfill({ status: 502, json: { error: '来源暂时不可用' } }),
    );
    await dialog.getByRole('button', { name: '探测模型' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('来源暂时不可用');
    await expect(dialog.getByRole('button', { name: '保存来源' })).toBeEnabled();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
  } finally {
    await page.request.delete(`/api/admin/providers/${provider.id}`, { data: {} });
    await page.request.patch('/api/preferences', {
      data: { theme: 'system', assistantIcon: null },
    });
  }
});

import { expect, test } from '@playwright/test';
import { useFixtureSession } from '../e2e-session';

test('administrator saves an upstream key and installs or revokes a device key', async ({
  page,
  baseURL,
}) => {
  await useFixtureSession(page);
  const officialOrigin = 'https://drift.kakamlab.com';
  const command = `curl -fsSL ${officialOrigin}/install.sh | bash`;
  // Render the official-site UI entirely through the local test server.
  await page.route(`${officialOrigin}/**`, async (route) => {
    const url = new URL(route.request().url());
    const response = await page.request.get(new URL(url.pathname + url.search, baseURL).href);
    await route.fulfill({ response });
  });
  const deviceKey = 'dsk_' + 'a'.repeat(43);
  await page.route('**/api/admin/openai-gateway/pool', (route) =>
    route.fulfill({ json: { upstreams: [], balances: [], balanceHistory: [], devices: [] } }),
  );
  let configured = false;
  let issued = false;
  await page.route('**/api/admin/openai-gateway', (route) =>
    route.fulfill({
      json: {
        configured,
        keys: issued
          ? [{ id: 'device', name: '开发机', prefix: deviceKey.slice(0, 12), createdAt: 1 }]
          : [],
      },
    }),
  );
  await page.route('**/api/admin/openai-gateway/config', (route) => {
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataJSON()).toEqual({ apiKey: 'fixture-upstream' });
    configured = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/admin/openai-gateway/keys', (route) => {
    expect(route.request().postDataJSON()).toEqual({ name: '开发机' });
    issued = true;
    return route.fulfill({ status: 201, json: { key: deviceKey } });
  });
  await page.route('**/api/admin/openai-gateway/keys/device', (route) => {
    expect(route.request().method()).toBe('DELETE');
    issued = false;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/#/settings/openai-gateway');
  await expect(page.getByRole('heading', { name: '开发机接入' })).toBeVisible();
  await expect(page.getByRole('button', { name: '复制配置命令' })).toHaveCount(0);
  await page.goto(`${officialOrigin}/#/settings/openai-gateway`);
  await expect(page.getByText(command, { exact: true })).toBeVisible();

  await page.getByLabel('OpenAI API 密钥', { exact: true }).fill('fixture-upstream');
  await page.getByRole('button', { name: '保存 OpenAI 密钥' }).click();
  await expect(page.getByLabel('新的 OpenAI API 密钥')).toBeEmpty();
  await page.getByLabel('设备名称').fill('开发机');
  await page.getByRole('button', { name: '签发设备密钥' }).click();
  const dialog = page.getByRole('dialog', { name: '保存设备密钥并配置 Codex' });
  await expect(dialog.getByLabel('开发机转发密钥')).toHaveValue(deviceKey);
  await expect(dialog.getByText(command, { exact: true })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.body.dataset.clipboard = text;
        },
      },
    });
  });
  await dialog.getByRole('button', { name: '复制配置命令' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', command);
  await expect(dialog.getByRole('button', { name: '配置命令已复制' })).toBeVisible();
  await dialog.getByText('使用独立启动器 codex-drift').click();
  await dialog.getByText('在远端终端粘贴安装').click();
  const pasteScript = await dialog.getByLabel('终端安装脚本').inputValue();
  expect(pasteScript).toContain('</dev/tty');
  expect(pasteScript).not.toContain(deviceKey);
  await dialog.getByRole('button', { name: '复制安装脚本' }).click();
  await expect(page.locator('body')).toHaveAttribute('data-clipboard', pasteScript);
  await expect(dialog.getByRole('status')).toHaveText('安装脚本已复制');
  const pending = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载已配置脚本' }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe('install-codex-drift.sh');
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream!) chunks.push(chunk);
  const contents = Buffer.concat(chunks).toString();
  expect(contents).toContain(deviceKey);
  expect(contents).not.toContain('fixture-upstream');
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(page.getByLabel('开发机转发密钥')).toHaveCount(0);
  await page.getByRole('button', { name: '撤销 开发机' }).click();
  await page.getByRole('button', { name: '确认撤销' }).click();
  await expect(page.getByText('尚未签发开发机密钥。')).toBeVisible();
});

test('administrator manages a pool, calibrates a budget and binds a device', async ({
  page,
}, info) => {
  await useFixtureSession(page);
  const group = `testing-${info.project.name}`;
  const organization = `org-${info.project.name}`;
  const upstream = `上游 ${info.project.name}`;
  const device = `设备 ${info.project.name}`;
  await page.goto('/#/settings/openai-gateway');
  await page.getByRole('button', { name: '添加上游密钥' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('上游名称').fill(upstream);
  await dialog.getByLabel('OpenAI 密钥', { exact: true }).fill(`fixture-key-${info.project.name}`);
  await dialog.getByLabel('OpenAI 组织 ID').fill(organization);
  await dialog.getByLabel('路由组', { exact: true }).fill(group);
  await dialog.getByLabel('月预算（USD）').fill('20');
  await dialog.getByLabel('预算用尽时').selectOption('enforce');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: `编辑 ${upstream}` }).click();
  await expect(dialog.getByLabel('替换 OpenAI 密钥（留空沿用）')).toBeEmpty();
  await expect(dialog.getByLabel('月预算（USD）')).toHaveValue('20');
  await page.route('**/api/admin/openai-gateway/upstreams/*/test', (route) =>
    route.fulfill({ json: { models: ['fixture-model'] } }),
  );
  await dialog.getByRole('button', { name: '测试已保存密钥的连接' }).click();
  await dialog.getByText('查看模型列表').click();
  await dialog.getByRole('button', { name: '填入可用模型' }).click();
  await expect(dialog.getByRole('textbox', { name: '可用模型', exact: true })).toHaveValue(
    'fixture-model',
  );
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: '记录组织余额' }).click();
  await dialog.getByLabel('OpenAI 组织 ID').fill(organization);
  await dialog.getByLabel('已确认余额（USD）').fill('30.50');
  const stalePause = dialog.getByRole('checkbox', {
    name: '超过 30 天未确认余额时，暂停向该组织分配请求',
  });
  await expect(stalePause).not.toBeChecked();
  await stalePause.check();
  const priorMonth = new Date(Date.now() - 31 * 86_400_000).toISOString().slice(0, 16);
  await dialog.getByLabel('确认时间（本地时间）').fill(priorMonth);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByRole('button', { name: `更新 ${organization} 余额` }).click();
  await expect(stalePause).toBeChecked();
  await dialog.getByRole('button', { name: '取消' }).click();
  await page.getByLabel('设备名称').fill(device);
  await page.getByLabel('设备路由组').selectOption(group);
  await page.getByRole('button', { name: '签发设备密钥' }).click();
  await dialog.getByRole('button', { name: '完成' }).click();
  await page.getByRole('button', { name: `配置 ${device} 路由` }).click();
  await expect(dialog.getByLabel('可用路由组')).toHaveValue(group);
  await dialog.getByLabel('上游分配').selectOption({ label: upstream });
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText(`路由组 ${group} · 固定 ${upstream}`)).toBeVisible();
  await page.getByText('模型计价费率', { exact: true }).click();
  await page.getByRole('button', { name: '添加模型费率' }).click();
  await dialog.getByLabel('模型 ID').fill(`fixture-model-${info.project.name}`);
  await dialog.getByLabel('普通输入').fill('1.1');
  await dialog.getByLabel('缓存读取').fill('0.1');
  await dialog.getByLabel('输出', { exact: true }).fill('2');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByLabel('筛选模型').fill(`fixture-model-${info.project.name}`);
  await expect(
    page.getByRole('rowheader', { name: `fixture-model-${info.project.name} / 标准` }),
  ).toBeVisible();
  // A missing upstream billing report can be resolved, including a genuine zero fee.
  let reviewed = false;
  await page.route('**/api/admin/openai-gateway/reviews?*', (route) =>
    route.fulfill({
      json: reviewed
        ? { attempts: [], total: 0 }
        : {
            attempts: [
              {
                id: 'review-fixture',
                upstreamName: upstream,
                model: 'fixture-model',
                endedAt: Date.now(),
                estimatedUsd: null,
                reservedUsd: 0.1,
                costState: 'unknown',
              },
            ],
            total: 1,
          },
    }),
  );
  await page.route('**/api/admin/openai-gateway/reviews/review-fixture', (route) => {
    expect(route.request().postDataJSON()).toEqual({ amountUsd: 0 });
    reviewed = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.getByText('核对未结费用', { exact: true }).click();
  await page.getByRole('button', { name: '核对', exact: true }).click();
  await dialog.getByLabel('确认费用（USD）').fill('0');
  await dialog.getByRole('button', { name: '确认入账' }).click();
  await expect(page.getByText('当前没有待核对费用。')).toBeVisible();
  await page.getByRole('link', { name: '查看转发看板' }).click();
  const report = page.getByRole('region', { name: '上游密钥报表' });
  await expect(report.getByRole('heading', { name: organization })).toBeVisible();
  await expect(
    report
      .locator('.gateway-org-balance')
      .filter({ has: page.getByRole('heading', { name: organization }) })
      .getByText('余额超过 30 天未确认，已暂停向该组织分配请求。'),
  ).toBeVisible();
  await page.getByLabel('看板时间范围').selectOption('custom');
  await page.getByRole('button', { name: '应用日期' }).click();
  await report.getByText(upstream, { exact: true }).click();
  await expect(report.getByText('当前可用预算', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '返回转发设置' }).click();
  await expect(page.getByRole('link', { name: '查看转发看板' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
});

import { test, expect, type Page } from '@playwright/test';
import { useFixtureSession } from '../e2e-session';

async function startProject(page: Page, name: string) {
  await useFixtureSession(page);
  await page.goto('/#/codex-web');
  await expect(page.getByText('ChatGPT plus', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '新建项目', exact: true }).click();
  await page.getByRole('textbox', { name: '项目名称' }).fill(name);
  await page.getByRole('button', { name: '创建项目', exact: true }).click();
  await expect(page.getByRole('button', { name: '切换项目对话' })).toContainText(name);
  await expect(page.getByRole('textbox', { name: '给 Codex 的消息' })).toBeVisible();
}
async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: '给 Codex 的消息' }).fill(text);
  await page.getByRole('button', { name: '发送给 Codex' }).click();
}
async function fits(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
    true,
  );
  const composer = await page.locator('.cw-composer').boundingBox();
  expect(composer).toBeTruthy();
  const dock = await page.locator('.mobile-navigation').boundingBox();
  expect(composer!.y + composer!.height).toBeLessThanOrEqual(
    dock?.y ?? page.viewportSize()!.height,
  );
}

test('private project, relay reference, generated files and production round trip', async ({
  page,
}, info) => {
  const suffix = info.project.name;
  const name = '工程笔记 · ' + suffix;
  await startProject(page, name);
  const result = await page.request.post('/api/relay', {
    data: { title: '工作交接 ' + suffix, content: '# 需求\n整理本周的工作记录' },
  });
  expect(result.ok()).toBeTruthy();
  await fits(page);
  await page.getByRole('button', { name: '导入并引用资料' }).click();
  await page.getByRole('button', { name: new RegExp('工作交接 ' + suffix) }).click();
  await page.getByRole('button', { name: '导入并引用', exact: true }).click();
  const input = page.getByRole('textbox', { name: '给 Codex 的消息' });
  await expect(input).toHaveValue(/inputs\/.+工作交接/);
  await page.getByRole('combobox', { name: 'Codex 模型' }).selectOption('mock-b');
  await page.getByRole('button', { name: '发送给 Codex' }).click();
  await expect(page.locator('.cw-turn .markdown')).toContainText('工作交接');
  await expect(page.locator('.cw-byline')).toContainText('mock-b');
  await send(page, '写入项目文件');
  await expect(page.locator('.cw-turn .markdown').last()).toContainText('写入项目文件');
  await expect(
    page.locator('.cw-turn').last().getByRole('button', { name: '保存到产物' }),
  ).toBeVisible();
  if (suffix === 'mobile')
    await page.getByRole('button', { name: '项目文件', exact: true }).click();
  await page.getByRole('button', { name: /结果\.md/ }).click();
  const dialog = page.getByRole('dialog', { name: '文件详情' });
  await expect(dialog).toContainText('# 项目结果');
  await dialog.getByRole('button', { name: '保存到产物' }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button', { name: '已保存的产物' }).click();
  await expect(page.getByRole('dialog', { name: '项目产物' })).toContainText('结果.md');
  await page.keyboard.press('Escape');
  if (suffix === 'mobile') await page.keyboard.press('Escape');
  await fits(page);
  await page.goto('/#/llm-production');
  await page
    .getByRole('region', { name: 'Codex 项目' })
    .getByRole('button', { name: new RegExp(name) })
    .click();
  await expect(page.getByRole('link', { name: '下载' })).toBeVisible();
  await page.getByRole('button', { name: '打开项目' }).click();
  await expect(page.locator('.cw-turn')).toHaveCount(2);
  await page.getByRole('button', { name: '导入并引用资料' }).click();
  await page.getByRole('radio', { name: '产物空间' }).check();
  await page.getByRole('button', { name: new RegExp('结果.md.*' + name) }).click();
  await page.getByRole('button', { name: '导入并引用', exact: true }).click();
  await expect(input).toHaveValue(/结果\.md/);
});

test('approvals survive reload, conversations keep their drafts and stopping interrupts only the selected task', async ({
  page,
}, info) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await startProject(page, '资料核对 ' + info.project.name);
  await send(page, '审批');
  await expect(page.getByRole('region', { name: '操作审批' })).toContainText('ls -l');
  await page.reload();
  await page.getByRole('button', { name: '仅批准本次' }).click();
  await expect(page.locator('.cw-turn .markdown')).toContainText('审批');
  await page.getByRole('button', { name: '发到中转站', exact: true }).click();
  await expect(page.getByText('已发送到信息中转站')).toBeVisible();
  const input = page.getByRole('textbox', { name: '给 Codex 的消息' });
  await input.fill('保留草稿');
  await page.getByRole('button', { name: '新建 Codex 对话' }).click();
  await expect(input).toHaveValue('');
  await send(page, '等待');
  await expect(page.getByRole('button', { name: '停止 Codex' })).toBeVisible();
  await page.getByRole('button', { name: '切换项目对话' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /审批/ }).click();
  await expect(input).toHaveValue('保留草稿');
  await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeDisabled();
  await fits(page);
  await page.getByRole('button', { name: '查看运行中的对话' }).click();
  await page.getByRole('button', { name: '停止 Codex' }).click();
  await expect(page.getByText('任务已停止')).toBeVisible();
  await page.getByRole('button', { name: '切换项目对话' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /审批/ }).click();
  await expect(input).toHaveValue('保留草稿');
  await expect(page.getByRole('button', { name: '发送给 Codex' })).toBeEnabled();
  await fits(page);
});

test('model-specific efforts and approval modes persist per thread and show native review outcomes', async ({
  page,
}, info) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await startProject(page, '执行设置 ' + info.project.name);
  const model = page.getByRole('combobox', { name: 'Codex 模型' });
  const effort = page.getByRole('combobox', { name: 'Codex 思考程度' });
  const reviewer = page.getByRole('combobox', { name: 'Codex 审批方式' });
  await expect(reviewer).toHaveValue('user');
  await expect(effort.locator('option').first()).toHaveText('默认（中）');
  await effort.selectOption('persistent');
  await expect(page.getByText(/持续思考可能消耗更多额度/)).toBeVisible();
  await model.selectOption('mock-b');
  await expect(effort).toHaveValue('');
  await expect(effort.locator('option')).toHaveText(['默认（低）', '低 · low', '高 · high']);
  await effort.selectOption('high');
  await model.selectOption('mock-a');
  await expect(effort).toHaveValue('high');
  await reviewer.selectOption('auto_review');
  await expect(page.getByText(/获批后可能在项目沙箱外执行/)).toBeVisible();
  await fits(page);
  await send(page, '自动通过');
  const byline = page.locator('.cw-byline').first();
  await expect(byline).toContainText('思考 · 高');
  await expect(byline).toContainText('自动审批');
  await page.getByText(/查看过程/).click();
  await expect(page.getByText('自动审批 · 命令已通过')).toBeVisible();
  await page.reload();
  await expect(model).toHaveValue('mock-a');
  await expect(effort).toHaveValue('high');
  await expect(reviewer).toHaveValue('auto_review');
  await send(page, '审批');
  await expect(page.getByRole('region', { name: '操作审批' })).toContainText('ls -l');
  for (const control of [model, effort, reviewer]) await expect(control).toBeDisabled();
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(reviewer).toBeEnabled();
  await page.getByRole('button', { name: '新建 Codex 对话' }).click();
  await expect(model).toHaveValue('');
  await expect(effort).toHaveValue('');
  await expect(reviewer).toHaveValue('user');
  await page.getByRole('button', { name: '切换项目对话' }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /自动通过/ })
    .click();
  await expect(reviewer).toHaveValue('auto_review');
  await reviewer.selectOption('user');
  await effort.selectOption('');
  await send(page, '恢复默认');
  await expect(page.locator('.cw-byline').last()).toContainText('思考 · 中');
  await expect(page.locator('.cw-byline').last()).toContainText('手动审批');
  await expect(byline).toContainText('自动审批');
  await fits(page);
});

test('large text, explicit local upload through relay and non-destructive project archiving', async ({
  page,
}, info) => {
  await useFixtureSession(page);
  const me = await (await page.request.get('/api/auth/me')).json();
  await page.addInitScript(
    (id) => localStorage.setItem('drift:font-size:' + id, 'large'),
    me.user.id,
  );
  const name = '项目测试 ' + info.project.name + ' · 在较大字号下保留完整名称';
  await startProject(page, name);
  await fits(page);
  await page.getByRole('button', { name: '导入并引用资料' }).click();
  await page.getByRole('radio', { name: '本机文件' }).check();
  await expect(page.getByRole('dialog')).toContainText('72 小时');
  await page.getByLabel('选择本机文件').setInputFiles({
    name: 'demo.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 项目资料'),
  });
  await page.getByRole('button', { name: '上传并导入' }).click();
  await expect(page.getByRole('textbox', { name: '给 Codex 的消息' })).toHaveValue(
    /inputs\/.+demo.md/,
  );
  await page.getByRole('button', { name: '管理项目', exact: true }).click();
  await page.getByRole('button', { name: '归档项目' }).click();
  await expect(page.getByText('项目已归档')).toBeVisible();
  await expect(page.getByRole('textbox', { name: '给 Codex 的消息' })).toHaveCount(0);
  await page.getByRole('button', { name: '所有项目' }).click();
  await page.getByRole('button', { name: '已归档', exact: true }).click();
  await page.getByRole('button', { name: '打开项目 ' + name }).click();
  await page.getByRole('button', { name: '管理项目', exact: true }).click();
  await page.getByRole('button', { name: '恢复项目' }).click();
  await expect(page.getByRole('textbox', { name: '给 Codex 的消息' })).toHaveValue(/demo.md/);
  if (info.project.name === 'mobile')
    await page.getByRole('button', { name: '项目文件', exact: true }).click();
  await page.getByRole('button', { name: 'inputs', exact: true }).click();
  await page.getByRole('button', { name: /demo.md/ }).click();
  const details = page.getByRole('dialog', { name: '文件详情' });
  await expect(details.getByRole('heading', { name: '文件详情' })).toBeVisible();
  await expect(details).toContainText('# 项目资料');
  expect(await details.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

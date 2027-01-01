import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../src/server/app';

// Private app + test keys. Only the final provider hop is simulated. A real
// route, vault, SQLite ledger and browser participate in each request.
test('two SDK devices can trace their own receipts through to separate live balances', async ({
  page,
}) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'drift-browser-ledger-'));
  const { app, kernel } = await createApp({
    dataDir,
    secret: 'temporary-ledger-ui-secret-32-characters',
    port: 0,
    host: '127.0.0.1',
    secureCookies: false,
    trustProxy: 0,
    clientDir: 'dist/client',
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const base = origin + '/api/admin/openai-gateway',
    sdk = origin + '/api/openai/v1';
  const model = 'gpt-browser-fixture';
  const originalFetch = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== 'https://api.openai.com/v1/responses')
      throw new Error('Unexpected provider endpoint');
    const auth = request.headers.get('authorization');
    const client =
      auth === 'Bearer mock-provider-A' ? 'A' : auth === 'Bearer mock-provider-B' ? 'B' : null;
    if (!client) throw new Error('Unexpected test credential');
    sent.push(client);
    const a = client === 'A';
    const input_tokens = a ? 100 : 200,
      output_tokens = a ? 10 : 20;
    const response = {
      model,
      status: 'completed',
      output: [],
      usage: {
        input_tokens,
        output_tokens,
        total_tokens: input_tokens + output_tokens,
        input_tokens_details: {
          cached_tokens: a ? 40 : 0,
          cache_write_tokens: a ? 20 : 100,
          cache_write_tokens_details: { ttl_30m_tokens: a ? 20 : 0, ttl_12h_tokens: a ? 0 : 100 },
        },
      },
    };
    if (!a) return Response.json(response);
    return new Response(
      'event: response.completed\ndata: ' +
        JSON.stringify({ type: 'response.completed', response }) +
        '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  const api = page.request;
  try {
    expect(
      (
        await api.post(origin + '/api/auth/register', {
          data: {
            email: 'dashboard@example.test',
            displayName: 'Ledger fixture',
            password: 'fixture',
          },
        })
      ).status(),
    ).toBe(201);
    expect(
      (
        await api.put(base + '/prices', {
          data: {
            model,
            tier: 'default',
            thresholdTokens: 0,
            input: 2,
            cached: 1,
            output: 3,
            write30m: 4,
            write12h: 5,
          },
        })
      ).ok(),
    ).toBeTruthy();
    async function setup(name: string) {
      const created = await api.post(base + '/upstreams', {
        data: { name: '上游 ' + name, apiKey: 'mock-provider-' + name, monthlyBudgetUsd: 1 },
      });
      expect(created.status()).toBe(201);
      const { id } = await created.json();
      expect(
        (await api.put(base + '/upstreams/' + id + '/balance', { data: { balanceUsd: 10 } })).ok(),
      ).toBeTruthy();
      const issued = await api.post(base + '/keys', {
        data: { name: '终端 ' + name, fixedUpstreamId: id },
      });
      expect(issued.status()).toBe(201);
      const headers = { authorization: 'Bearer ' + (await issued.json()).key };
      const check = await (await api.get(sdk + '/drift/status', { headers })).json();
      expect(check.upstreamRef).toBe(id.slice(0, 8));
      expect(check.status).toBe('ready');
      const call = async () => {
        const result = await api.post(sdk + '/responses', {
          headers,
          data: { model, input: 'fixture', stream: name === 'A' },
        });
        expect(result.status()).toBe(200);
        return result.headers()['x-drift-request-id'];
      };
      return { id, headers, call };
    }
    const a = await setup('A'),
      b = await setup('B');
    expect(sent).toHaveLength(0);
    const receipt = await b.call();
    for (let i = 0; i < 6; i++) await a.call();
    expect(sent).toEqual(['B', ...Array(6).fill('A')]);
    const refused = await api.post(sdk + '/responses', {
      headers: b.headers,
      data: { model, store: true, input: 'not forwarded' },
    });
    expect(refused.status()).toBe(400);
    expect(sent).toHaveLength(7);
    const rows = kernel.ctx.db.all<{ upstream_id: string; count: number; cost: number }>(
      'SELECT upstream_id,count(*) AS count,sum(cost_micros) AS cost FROM openai_gateway_attempts GROUP BY upstream_id ORDER BY count DESC',
    );
    expect(rows.map((r) => [r.upstream_id, r.count, r.cost])).toEqual([
      [a.id, 6, 1380],
      [b.id, 1, 760],
    ]);
    await page.goto(origin + '/#/usage/openai-gateway');
    const first = page.getByRole('article', { name: '上游 A 的费用' });
    const second = page.getByRole('article', { name: '上游 B 的费用' });
    await first.locator('summary').click();
    await second.locator('summary').click();
    await expect(first.getByText(/独立估算余额/)).toBeVisible();
    await expect(first).toContainText('$9.99862');
    await expect(second).toContainText('$9.99924');
    await expect(page.getByRole('region', { name: '转发费用' })).toContainText('$0.00214');
    const devices = page.getByRole('region', { name: '设备 Key 活动' });
    await expect(devices.getByRole('listitem').filter({ hasText: '终端 B' })).toContainText(
      'HTTP 400',
    );
    await expect(second).toContainText('#' + receipt.slice(0, 8));
    await expect(second).toContainText('220 Token');
    await expect(page.getByText(/待核对|确认入账|核对未结/)).toHaveCount(0);
    await b.call();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(second).toContainText('$9.99848');
    await expect(second.getByRole('listitem')).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    await kernel.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

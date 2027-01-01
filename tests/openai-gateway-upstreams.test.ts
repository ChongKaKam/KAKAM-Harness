import assert from 'node:assert/strict';
import { test } from 'node:test';
import dns from 'node:dns';
import {
  createUpstreamClient,
  lookupPublicUpstream,
  upstreamBaseUrl,
} from '../src/features/openai-gateway/upstream';
import { officialBaseUrl, upstreamSource } from '../src/features/openai-gateway/pool-types';

test('canonical upstream prefixes preserve provider paths and determine the source label', () => {
  assert.equal(upstreamBaseUrl.parse(' HTTPS://API.OPENAI.COM:443/v1/ '), officialBaseUrl);
  assert.equal(upstreamSource(officialBaseUrl), 'official');
  const custom = upstreamBaseUrl.parse('https://Compatible.EXAMPLE.test:8443/team/api/v2//');
  assert.equal(custom, 'https://compatible.example.test:8443/team/api/v2');
  assert.equal(upstreamSource(custom), 'custom');
  assert.equal(upstreamBaseUrl.parse('https://relay.example.test/'), 'https://relay.example.test');
  assert.equal(
    upstreamSource(upstreamBaseUrl.parse('https://api.openai.com.example.test/v1')),
    'custom',
  );
});

test('upstream storage excludes insecure hosts, ambiguous paths, credentials and endpoint URLs', () => {
  for (const value of [
    'http://relay.example.test/v1',
    'https://auth:token@relay.example.test/v1',
    'https://relay.example.test/v1?key=x',
    'https://relay.example.test/v1#hash',
    'https://relay.example.test/v1/../models',
    'https://relay.example.test/%2e%2e/foo',
    'https://relay.example.test/v1/models',
    'https://relay.example.test/v1/chat/completions/',
    'https://relay.example.test/responses/',
    'https://api.openai.com',
    'https://api.openai.com:8443/v1',
    'https://api.openai.com/v2',
    'https://local/v1',
    'https://localhost/v1',
    'https://service.local/v1',
    'https://127.1/v1',
    'https://[::1]/v1',
    'https://[::ffff:127.0.0.1]/v1',
    'https://169.254.169.254/v1',
    'https://10.0.0.1/v1',
    'https://192.168.1.1:8000/v1',
    'https://172.16.0.4/v1',
    'https://100.64.0.1/v1',
    'https://[fd00::1]/v1',
    'https://relay.example.test/v1\\next',
    'https://relay.example.test/v1\n/private',
  ])
    assert.equal(upstreamBaseUrl.safeParse(value).success, false, value);
});

test('socket lookup blocks a local DNS resolution before establishing a connection', async () => {
  for (const all of [true, false]) {
    await assert.rejects(
      new Promise((resolve, reject) => {
        lookupPublicUpstream('localhost', { all }, (error, address) =>
          error ? reject(error) : resolve(address),
        );
      }),
      /Upstream network is not allowed/,
    );
  }
});

test('the custom fetch dispatcher enforces the socket check even when the hostname looks public', async (t) => {
  const upstream = createUpstreamClient();
  t.after(() => upstream.destroy());
  let resolved = false;
  t.mock.method(
    dns,
    'lookup',
    (
      host: string,
      options: dns.LookupAllOptions,
      done: (error: null, records: dns.LookupAddress[]) => void,
    ) => {
      assert.equal(host, 'vendor.example.test');
      assert.equal(options.all, true);
      resolved = true;
      process.nextTick(() => done(null, [{ address: '127.0.0.1', family: 4 }]));
    },
  );
  await assert.rejects(
    upstream.request(
      { base_url: 'https://vendor.example.test/v1', organization: '', project: '' },
      'fixture',
      'models',
      AbortSignal.timeout(2000),
    ),
    (error: Error) =>
      error.cause instanceof Error && error.cause.message === 'Upstream network is not allowed.',
  );
  assert.ok(resolved);
});

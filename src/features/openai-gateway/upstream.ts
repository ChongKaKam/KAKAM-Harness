import dns from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';
import { z } from 'zod';
import { HttpError } from '../../kernel/http';
import { officialBaseUrl } from './pool-types';

const invalidBase = '请输入上游的公网 HTTPS API 前缀，不含凭据、查询参数或具体接口路径。';

function publicAddress(value: string) {
  const ip = ipaddr.parse(value);
  return (
    ip.range() === 'unicast' && (ip.kind() === 'ipv4' || (ip.toByteArray()[0] & 0xe0) === 0x20)
  );
}

// Always connect to an address from the very lookup we validated. Literal IPs
// bypass the socket lookup hook, so they must be checked in the URL parser too.
export const lookupPublicUpstream: LookupFunction = (host, options, callback) => {
  dns.lookup(host, { ...options, all: true }, (error, records) => {
    if (error) return callback(error, []);
    if (!records.length || records.some((record) => !publicAddress(record.address)))
      return callback(new Error('Upstream network is not allowed.'), []);
    if (options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  });
};

function normalizeBaseUrl(value: string) {
  if (!/^https:\/\/[^/]/i.test(value) || /[\s\\?#\p{C}]/u.test(value)) return;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.port === '0') return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (!publicAddress(host)) return;
  } else if (
    !host.includes('.') ||
    host.endsWith('.') ||
    /\.(?:localhost|local|internal|lan)$/i.test(host)
  )
    return;
  // Never normalize an endpoint or a disguised path into an official credential.
  if (/(?:^|\/)\.{1,2}(?:\/|$)|%|@/.test(value)) return;
  const path = url.pathname.replace(/\/+$/, '');
  if (
    path.includes('%') ||
    /(?:^|\/)(?:responses|models|chat\/completions)$/i.test(path) ||
    /(?:sk-|dsk_)[\w-]{12,}/i.test(value)
  )
    return;
  const base = url.origin + path;
  if (base.length > 2048 || (host === 'api.openai.com' && base !== officialBaseUrl)) return;
  return base;
}

export const upstreamBaseUrl = z
  .string()
  .trim()
  .max(2048)
  .transform((value, ctx) => {
    const base = normalizeBaseUrl(value);
    if (base) return base;
    ctx.addIssue({ code: 'custom', message: invalidBase });
    return z.NEVER;
  });

export function lacksCatalog(baseUrl: string, status: number) {
  return baseUrl !== officialBaseUrl && [404, 405, 501].includes(status);
}

export type UpstreamEndpoint = 'models' | 'responses' | 'chat/completions';
interface Target {
  base_url: string;
  organization: string;
  project: string;
}
export const responsesLiteHeader = 'x-openai-internal-codex-responses-lite';

export function createUpstreamClient() {
  const dispatcher = new Agent({ connect: { lookup: lookupPublicUpstream } });
  return {
    destroy: () => dispatcher.destroy(),
    request(
      target: Target,
      apiKey: string,
      endpoint: UpstreamEndpoint,
      signal: AbortSignal,
      body?: object,
      responsesLite = false,
    ) {
      const base = normalizeBaseUrl(target.base_url);
      if (!base || base !== target.base_url)
        throw new HttpError(503, 'Invalid upstream configuration.');
      const official = base === officialBaseUrl;
      const init: RequestInit & { dispatcher?: Agent } = {
        method: endpoint === 'models' ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + apiKey,
          ...(official && target.organization && { 'OpenAI-Organization': target.organization }),
          ...(official && target.project && { 'OpenAI-Project': target.project }),
          ...(body && { 'Content-Type': 'application/json' }),
          ...(official &&
            endpoint === 'responses' &&
            responsesLite && { [responsesLiteHeader]: 'true' }),
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
        ...(!official && { dispatcher }),
      };
      return fetch(base + '/' + endpoint, init);
    },
  };
}

export type UpstreamClient = ReturnType<typeof createUpstreamClient>;

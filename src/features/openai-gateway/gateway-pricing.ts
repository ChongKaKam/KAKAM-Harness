import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import { Router } from 'express';
import { z } from 'zod';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { Database } from '../../kernel/database';
import { requireAdmin } from '../../kernel/http';
import type { GatewayPrice, GatewayTier } from './pricing-types';

const unitRate = z.number().min(0).max(100_000);
const rule = z.strictObject({
  model: z.string().trim().min(1).max(200),
  tier: z.enum(['default', 'priority', 'flex', 'ultrafast']),
  thresholdTokens: z.number().int().min(0).max(100_000_000),
  input: unitRate,
  cached: unitRate,
  output: unitRate,
  write30m: unitRate.nullish().transform((v) => v ?? null),
  write12h: unitRate.nullish().transform((v) => v ?? null),
});
type Rule = z.output<typeof rule>;
type Rates = Pick<Rule, 'input' | 'cached' | 'output' | 'write30m' | 'write12h'>;

// Standard USD per million text tokens. Source and snapshot date are published with the settings.
const builtin: GatewayPrice[] = [];
function modelRates(
  model: string,
  input: number,
  cached: number,
  output: number,
  options: { long?: boolean; writes?: boolean; fast?: boolean; snapshot?: string } = {},
) {
  const snapshot = options.snapshot ?? '2026-11-29';
  for (const tier of (options.fast ? ['default', 'priority'] : ['default']) as GatewayTier[]) {
    for (const thresholdTokens of options.long ? [0, 272001] : [0]) {
      const scale = tier === 'priority' ? 2 : 1;
      const inputScale = scale * (thresholdTokens ? 2 : 1);
      builtin.push({
        id: [snapshot, model, tier, thresholdTokens].join('/'),
        source: 'builtin',
        effectiveAt: Date.parse(snapshot),
        model,
        tier,
        thresholdTokens,
        input: input * inputScale,
        cached: cached * inputScale,
        output: output * scale * (thresholdTokens ? 1.5 : 1),
        write30m: options.writes ? input * inputScale * 1.25 : null,
        write12h: options.writes ? input * inputScale * 2.5 : null,
      });
    }
  }
}
const modern = { long: true, writes: true, fast: true };
modelRates('gpt-6.3-astra', 8, 0.4, 40, { ...modern, snapshot: '2026-12-13' });
modelRates('gpt-6.2-astra', 8, 0.4, 40, modern);
modelRates('gpt-6.2-sol', 2, 0.1, 10, modern);
modelRates('gpt-6-astra', 10, 1, 50, modern);
modelRates('gpt-6.1-sol', 2, 0.1, 10, modern);
modelRates('gpt-6.1-terra', 1, 0.05, 5, { long: true, writes: true });
modelRates('gpt-6-luna', 0.1, 0.01, 0.5, { long: true, writes: true });
modelRates('gpt-5.5', 5, 0.5, 30, { long: true });
modelRates('gpt-5.4', 2.5, 0.25, 15, { long: true });
modelRates('gpt-5.4-mini', 0.75, 0.075, 4.5);
modelRates('gpt-5.4-nano', 0.2, 0.02, 1.25);
modelRates('gpt-5.3-codex', 1.75, 0.175, 14);
modelRates('gpt-5.2-codex', 1.75, 0.175, 14);
modelRates('gpt-5.2', 1.75, 0.175, 14);
modelRates('gpt-5-codex', 1.25, 0.125, 10);
modelRates('gpt-4o', 2.5, 1.25, 10);
modelRates('gpt-4o-mini', 0.15, 0.075, 0.6);

// Derive only officially supported tiers, keeping each context threshold and
// its own version. Local rates continue to take precedence.
function addTier(model: string, tier: GatewayTier, factor: number, effective = '2026-12-16') {
  for (const base of builtin.filter((p) => p.model === model && p.tier === 'default')) {
    const scale = (amount: number) => Number((amount * factor).toFixed(8));
    builtin.push({
      ...base,
      tier,
      id: [effective, model, tier, base.thresholdTokens].join('/'),
      effectiveAt: Date.parse(effective),
      input: scale(base.input),
      output: scale(base.output),
      cached: scale(base.cached),
      write30m: base.write30m === null ? null : scale(base.write30m),
      write12h: base.write12h === null ? null : scale(base.write12h),
    });
  }
}
for (const model of ['gpt-6.1-terra', 'gpt-6-luna']) addTier(model, 'priority', 2);
for (const model of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'])
  addTier(model, 'flex', 0.5);
addTier('gpt-6.1-sol', 'ultrafast', 6);
for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
  addTier(model, 'ultrafast', 3);
  // March 1, midnight Pacific time (before daylight saving).
  addTier(model, 'ultrafast', 6, '2027-03-01T08:00:00Z');
}
builtin.sort((a, b) => b.effectiveAt - a.effectiveAt);
// Published maximum output for the models in this snapshot. A local-only model needs an explicit limit.
const outputLimits = new Map(
  builtin.map(({ model }) => [model, model.startsWith('gpt-4o') ? 16384 : 128000]),
);

function priceList(
  db: Database,
  userId: string,
  at: number,
  model?: string,
  tier?: string,
): GatewayPrice[] {
  // A local version supersedes the same model/tier/threshold, including built-ins.
  const rows = db.all<{
    id: string;
    model: string;
    tier: GatewayTier;
    thresholdTokens: number;
    effectiveAt: number;
    rates: string;
  }>(
    `SELECT id,model,tier,threshold_tokens AS thresholdTokens,effective_at AS effectiveAt,rates_json AS rates
      FROM openai_gateway_prices WHERE user_id=? AND effective_at<=?
      ${model === undefined ? '' : ' AND model=? AND tier=?'}
      ORDER BY effective_at DESC, rowid DESC`,
    userId,
    at,
    ...(model === undefined ? [] : [model, tier!]),
  );
  const local = rows.map(({ rates, ...row }): GatewayPrice => ({
    ...row,
    ...(JSON.parse(rates) as Rates),
    source: 'local',
  }));
  const seen = new Set<string>();
  return [
    ...local,
    ...builtin.filter(
      (p) => p.effectiveAt <= at && (model === undefined || (p.model === model && p.tier === tier)),
    ),
  ].filter((p) => {
    const key = JSON.stringify([p.model, p.tier, p.thresholdTokens]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function pricesFor(db: Database, userId: string, model: unknown, tier: unknown, at: number) {
  if (typeof model !== 'string') return [];
  const normalizedTier =
    tier == null || tier === 'auto' ? 'default' : tier === 'fast' ? 'priority' : tier;
  if (typeof normalizedTier !== 'string') return [];
  const exact = priceList(db, userId, at, model, normalizedTier);
  const alias = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return (
    exact.length || alias === model ? exact : priceList(db, userId, at, alias, normalizedTier)
  ).sort((a, b) => b.thresholdTokens - a.thresholdTokens);
}

export function createGatewayPriceRouter(ctx: Context) {
  const router = Router();
  const path = '/admin/openai-gateway/prices';
  router.use(path, requireAdmin, (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get(path, (req, res) =>
    res.json({
      prices: priceList(ctx.db, req.user!.id, Date.now()).sort(
        (a, b) =>
          a.model.localeCompare(b.model) ||
          a.tier.localeCompare(b.tier) ||
          a.thresholdTokens - b.thresholdTokens,
      ),
    }),
  );
  router.put(path, (req, res) => {
    const { model, tier, thresholdTokens, ...rates } = rule.parse(req.body);
    ctx.db.run(
      `INSERT INTO openai_gateway_prices(id,user_id,model,tier,threshold_tokens,effective_at,rates_json)
      SELECT ?,?,?,?,?,MAX(?,COALESCE(MAX(effective_at)+1,0),
        COALESCE((SELECT MAX(started_at)+1 FROM openai_gateway_attempts WHERE user_id=?),0)),? FROM openai_gateway_prices
      WHERE user_id=? AND model=? AND tier=? AND threshold_tokens=?`,
      randomUUID(),
      req.user!.id,
      model,
      tier,
      thresholdTokens,
      Date.now(),
      req.user!.id,
      JSON.stringify(rates),
      req.user!.id,
      model,
      tier,
      thresholdTokens,
    );
    res.json({ ok: true });
  });
  return router;
}

const count = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const money = (n: number) => (Number.isSafeInteger(Math.round(n)) && n >= 0 ? Math.round(n) : null);
type Body = Record<string, unknown>;
export interface GatewayCostDetails {
  input: number | null;
  output: number | null;
  cached: number | null;
  writes30m?: number | null;
  writes12h?: number | null;
  writeTotal?: number | null;
  model?: string | null;
  tier?: string | null;
  extraCharges?: boolean;
  richInput?: boolean;
  richOutput?: boolean;
  webSearchCalls?: number;
}

// OpenAI can report just the total writes. A single lifetime is unambiguous
// unless a breakpoint overrides it. Never infer how a mixed prefix was billed.
function cacheWrites(body: Body, d: GatewayCostDetails, total: number) {
  if (count(d.writes30m) || count(d.writes12h)) {
    const short = d.writes30m ?? total - d.writes12h!;
    const long = d.writes12h ?? total - short;
    if (count(short) && count(long) && short + long === total) return { short, long };
    return;
  }
  const options = body.prompt_cache_options as { ttl?: unknown; mode?: unknown } | undefined;
  const ttl = options?.ttl ?? '30m';
  if (options?.mode != null && options.mode !== 'implicit' && options.mode !== 'explicit') return;
  const lifetimes = new Set(options?.mode === 'explicit' ? [] : [ttl]);
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!Array.isArray(item?.content)) continue;
      for (const part of item.content) {
        const breakpoint = part?.prompt_cache_breakpoint;
        if (breakpoint) lifetimes.add(breakpoint.ttl ?? ttl);
      }
    }
  }
  if (lifetimes.size !== 1) return;
  if (lifetimes.has('12h')) return { short: 0, long: total };
  if (lifetimes.has('30m')) return { short: total, long: 0 };
}

// Responses in explicit-only mode with no breakpoints neither read nor write
// cache. Price the reported input, leaving the provider's token fields as-is.
function explicitWithoutCache(body: Body) {
  const options = body.prompt_cache_options as { mode?: unknown } | undefined;
  if (options?.mode !== 'explicit' || body.messages !== undefined) return false;
  if (typeof body.input === 'string') return true;
  return (
    Array.isArray(body.input) &&
    !body.input.some(
      (item) =>
        item?.prompt_cache_breakpoint ||
        (Array.isArray(item?.content) &&
          item.content.some(
            (part: { prompt_cache_breakpoint?: unknown } | null) => part?.prompt_cache_breakpoint,
          )),
    )
  );
}

export function readGatewayCost(
  db: Database,
  userId: string,
  body: Body,
  d: GatewayCostDetails,
  startedAt: number,
) {
  const prices = pricesFor(
    db,
    userId,
    d.model ?? body.model,
    d.tier ?? body.service_tier,
    startedAt,
  );
  // An unknown context length can also make the output rate ambiguous.
  const p = prices.find((p) => p.thresholdTokens <= (d.input ?? 0));
  // Standard Responses web search is $10/1,000 calls. Preview tools and other charges stay partial.
  const searchFee =
    count(d.webSearchCalls) &&
    d.webSearchCalls > 0 &&
    Array.isArray(body.tools) &&
    body.tools.some((t) => t?.type === 'web_search') &&
    !body.tools.some((t) => typeof t?.type === 'string' && t.type.startsWith('web_search_preview'))
      ? money(d.webSearchCalls * 10000)
      : null;
  const unknown = { costMicros: searchFee, complete: false, priceVersion: p?.id ?? null };
  if (!p || (d.input === null && prices.length > 1)) return unknown;
  let amount = searchFee ?? 0;
  let hasCost = searchFee !== null;
  let complete =
    !d.extraCharges && !d.richInput && !d.richOutput && (!d.webSearchCalls || searchFee !== null);
  const add = (n: unknown, rate: number | null) => {
    if (!count(n) || (n > 0 && rate === null)) {
      complete = false;
      return;
    }
    hasCost = true;
    amount += n * (rate ?? 0);
  };
  if (!d.richOutput) add(d.output, p.output);
  if (d.richInput) return { ...unknown, costMicros: hasCost ? money(amount) : null };
  const reportedWrites =
    count(d.writes30m) && count(d.writes12h) ? d.writes30m + d.writes12h : null;
  const writes =
    d.writeTotal ?? reportedWrites ?? (p.write30m === null && p.write12h === null ? 0 : null);
  const conflictingWrites =
    writes !== null &&
    ((reportedWrites !== null && reportedWrites !== writes) ||
      (d.writes30m ?? 0) > writes ||
      (d.writes12h ?? 0) > writes);
  if (conflictingWrites) complete = false;
  else if (
    count(d.input) &&
    !d.cached &&
    !writes &&
    !d.writes30m &&
    !d.writes12h &&
    (d.input === 0 || explicitWithoutCache(body))
  )
    add(d.input, p.input);
  else if (
    count(d.input) &&
    count(d.cached) &&
    d.cached <= d.input &&
    (writes === null || (count(writes) && writes + d.cached <= d.input))
  ) {
    add(d.cached, p.cached);
    if (writes === null) {
      // Fully cached input has no remaining tokens that could incur a write.
      if (d.input !== d.cached || d.writes30m || d.writes12h) complete = false;
    } else {
      add(d.input - d.cached - writes, p.input);
      if (writes > 0) {
        const split = cacheWrites(body, d, writes);
        add(split?.short, p.write30m);
        add(split?.long, p.write12h);
      }
    }
  } else complete = false;
  const costMicros = hasCost ? money(amount) : null;
  return { costMicros, complete: complete && costMicros !== null, priceVersion: p.id };
}

export function estimateGatewayReservation(db: Database, userId: string, body: Body) {
  let mediaAllowance = 0;
  let chargeableTools = false;
  const input = {
    instructions: body.instructions,
    messages: body.messages,
    input: body.input,
    tools: body.tools,
    functions: body.functions,
    response_format: body.response_format,
    text: body.text,
  };
  const json = JSON.stringify(input, (field, v) => {
    // Codex can introduce tools in a later additional_tools or tool_search_output item.
    if (
      field === 'tools' &&
      Array.isArray(v) &&
      v.some(
        (tool) =>
          !['function', 'custom', 'namespace', 'local_shell', 'tool_search'].includes(tool?.type),
      )
    )
      chargeableTools = true;
    if (
      v &&
      typeof v === 'object' &&
      ('encrypted_content' in v ||
        [
          'input_image',
          'image_url',
          'input_file',
          'input_audio',
          'compaction',
          'image_generation_call',
        ].includes(v.type))
    ) {
      mediaAllowance += 2048;
      return '[media or opaque history]';
    }
    return v;
  });
  const bytes = Buffer.byteLength(json);
  // Bound synchronous BPE work on large Codex histories. No body or tokens are written to disk.
  const estimatedInputTokens =
    (bytes <= 96_000 && /^(gpt-[456]|o[134])/.test(String(body.model))
      ? countTokens(json, { disallowedSpecial: new Set<string>() })
      : Math.ceil(bytes / 3)) + mediaAllowance;
  const prices = pricesFor(db, userId, body.model, body.service_tier, Date.now());
  const requested = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
  const defaultLimit =
    outputLimits.get(String(body.model).replace(/-\d{4}-\d{2}-\d{2}$/, '')) ?? null;
  const limit = count(requested) && requested > 0 ? requested : defaultLimit;
  const n = body.n === undefined ? 1 : body.n;
  const estimate = (tokens: number, output: number, conservative: boolean) => {
    const eligible = prices.filter((p) => p.thresholdTokens <= tokens);
    if (!eligible.length || !count(n) || n < 1) return null;
    const rates = conservative ? eligible : eligible.slice(0, 1);
    return money(
      Math.ceil(
        Math.max(
          ...rates.map(
            (p) =>
              tokens * Math.max(p.input, p.cached, p.write30m ?? 0, p.write12h ?? 0) +
              output * p.output * n,
          ),
        ),
      ),
    );
  };
  const bounded =
    mediaAllowance === 0 &&
    !chargeableTools &&
    !body.previous_response_id &&
    !body.conversation &&
    !body.audio &&
    !body.web_search_options;
  return {
    estimatedInputTokens,
    reservedMicros: estimate(estimatedInputTokens, Math.min(limit ?? 2048, 2048), false),
    constrainedMicros: bounded && limit !== null ? estimate(bytes + 64, limit, true) : null,
    priceVersion: prices.find((p) => p.thresholdTokens <= estimatedInputTokens)?.id ?? null,
  };
}

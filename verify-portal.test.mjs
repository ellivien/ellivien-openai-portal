import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Script, runInNewContext } from 'node:vm';

test('Flex is opt-in and gated by the exact configured model', () => {
  const make = (model, props) => modelConfig.buildResponseRequest({ messages: [], ...props }, { OPENAI_MODEL: model });
  assert.equal(make('', { service_tier: 'flex' }).service_tier, 'default');
  assert.equal(make('', { useFlex: true }).service_tier, 'flex');
  assert.throws(() => make('', { useFlex: 'false' }));
  for (const model of [...Object.keys(modelConfig.MODEL_PRESETS), 'other']) {
    if (model === 'gpt-5.6-sol') continue;
    assert.equal(make(model, {}).service_tier, undefined);
    assert.throws(() => make(model, { useFlex: true }));
  }
});

test('stored message metadata is not forwarded to the Responses API', () => {
  const messages = [
    { role: 'user', content: 'Hello', timestamp: '2026-12-28T18:34:00.000Z' },
    { role: 'assistant', content: 'Hi', timestamp: '2026-12-28T18:34:01.000Z', localOnly: true }
  ];

  const request = modelConfig.buildResponseRequest({ messages });

  assert.deepEqual(request.input, [
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi' }
  ]);
  assert.equal(messages[0].timestamp, '2026-12-28T18:34:00.000Z');
  assert.equal(messages[1].localOnly, true);
});

test('both proxies protect capability checks and classify capacity failures', async () => {
  const saved = { ...process.env };
  const original = globalThis.fetch;
  try {
    process.env.AUTH_SESSION_SECRET = 'test';
    delete process.env.OPENAI_MODEL;
    let calls = 0;
    globalThis.fetch = async (_, options) => {
      calls++;
      assert.equal(JSON.parse(options.body).service_tier, 'flex');
      return { ok: false, status: 429, headers: new Headers({ 'retry-after-ms': '1200', 'retry-after': '3' }),
        json: async () => ({ error: { code: 'flex_unavailable' } }) };
    };
    const probe = { capabilitiesOnly: true };
    assert.equal((await kvProxy.handler(makeEvent(probe))).statusCode, 401);
    for (const proxy of [ordinaryProxy, kvProxy]) {
      const send = body => proxy.handler(makeEvent(body, { authenticated: true }));
      assert.deepEqual(JSON.parse((await send(probe)).body), {
        supportsFlex: true,
        supportsPromptCacheControl: true
      });
      const result = await send({ messages: [], useFlex: true });
      assert.equal(result.statusCode, 429);
      assert.deepEqual(JSON.parse(result.body), { flexCapacity: true, retryMs: 1200 });
      process.env.OPENAI_MODEL = 'gpt-4.1';
      assert.equal((await send({ messages: [], useFlex: true })).statusCode, 400);
      delete process.env.OPENAI_MODEL;
    }
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = original;
    delete process.env.AUTH_SESSION_SECRET;
    delete process.env.OPENAI_MODEL;
    Object.assign(process.env, saved);
  }
});

test('both pages retry only on confirmed capacity and only by explicit choice', async () => {
  for (const dir of ['', 'Password + KV Sync - Activate Later/']) {
    const html = await readFile(new URL(dir + 'index.html', import.meta.url), 'utf8');
    for (const script of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) new Script(script[1]);
    const code = html.slice(html.indexOf('async function requestReply'), html.indexOf('async function sendMessage'));
    const calls = [];
    const choices = ['retry', 'standard'];
    const busy = { status: 429, json: async () => ({ flexCapacity: true, retryMs: 900 }) };
    const ok = { ok: true, json: async () => ({ message: 'ok' }) };
    const responses = [busy, busy, ok, ok, { status: 504 }, { status: 429, json: async () => ({}) }, busy];
    const send = runInNewContext(code + ' requestReply', {
      portalPost: body => { calls.push(body.useFlex); return responses.shift(); },
      chooseFlexRetry: delay => { assert.equal(delay, 900); return choices.shift(); }
    });
    await send({}, true);
    await send({}, true);
    assert.deepEqual(calls, [true, true, false, true]);
    await assert.rejects(send({}, true), /504/);
    await assert.rejects(send({}, true), /429/);
    await assert.rejects(send({}, true), /Cancelled/);
    assert.equal(calls.length, 7);
  }
});

const require = createRequire(import.meta.url);
const ordinaryProxy = require('./netlify/functions/openai-proxy.js');
const kvProxy = require('./Password + KV Sync - Activate Later/netlify/functions/openai-proxy.js');
const { buildPromptCacheRequest } = require('./netlify/functions/prompt-cache.js');

test('prompt cache modes build the intended GPT-5.6 breakpoints', () => {
  const messages = [
    { role: 'system', content: 'Stable companion identity' },
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: 'Current question' }
  ];
  const automatic = buildPromptCacheRequest(messages, 'automatic', 'Current local time');
  assert.equal(automatic.prompt_cache_options, undefined);
  assert.equal(automatic.input.at(-2).role, 'developer');

  assert.deepEqual(buildPromptCacheRequest(messages, '30m').prompt_cache_options, {
    mode: 'implicit', ttl: '30m'
  });
  assert.deepEqual(buildPromptCacheRequest(messages, '12h').prompt_cache_options, {
    mode: 'implicit', ttl: '12h'
  });

  const split = buildPromptCacheRequest(messages, 'split', 'Current local time');
  assert.deepEqual(split.prompt_cache_options, { mode: 'explicit', ttl: '30m' });
  assert.deepEqual(split.input[0].content[0].prompt_cache_breakpoint, {
    mode: 'explicit', ttl: '12h'
  });
  assert.deepEqual(split.input[2].content[0].prompt_cache_breakpoint, { mode: 'explicit' });
  assert.equal(split.input[2].content[0].type, 'output_text');
  assert.equal(split.input.at(-2).content, 'Current local time');
  const extended = buildPromptCacheRequest(messages, 'split', 'Current local time', [
    { role: 'developer', content: 'Triggered memory' }
  ]);
  assert.deepEqual(extended.input.slice(0, 3), split.input.slice(0, 3));
  assert.equal(extended.input.at(-3).content, 'Triggered memory');
  assert.equal(extended.input.at(-2).content, 'Current local time');
  assert.equal(extended.input.at(-1).content, 'Current question');
  assert.throws(() => buildPromptCacheRequest(messages, 'forever'), /Invalid prompt cache mode/);
  assert.deepEqual(buildPromptCacheRequest(messages).prompt_cache_options, { mode: 'implicit', ttl: '12h' });
});
const modelConfig = require('./netlify/functions/openai-model-config.js');
const releaseFiles = require('./scripts/release-files.cjs');

process.env.OPENAI_API_KEY = 'test-only-api-key';

const successfulResponse = {
  model: 'gpt-5.6-sol',
  usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
  output: [
    { type: 'reasoning', content: [] },
    {
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'output_text', text: 'The room is smaller, ' },
        { type: 'output_text', text: 'but the fire fits.' }
      ]
    }
  ]
};

function makeEvent(body, { authenticated = false } = {}) {
  const headers = authenticated
    ? { host: 'localhost:8888', authorization: 'Bearer local-dev-bypass' }
    : {};
  return { httpMethod: 'POST', headers, body: JSON.stringify(body) };
}

async function withMockFetch(callback) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => successfulResponse
    };
  };
  try {
    return await callback(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('ordinary proxy uses Responses with explicit voice settings', async () => {
  await withMockFetch(async calls => {
    const result = await ordinaryProxy.handler(makeEvent({
      messages: [{ role: 'user', content: 'Hello' }],
      reasoningEffort: 'high',
      verbosity: 'medium',
      promptCacheMode: '12h'
    }));

    assert.equal(result.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');

    const providerBody = JSON.parse(calls[0].options.body);
    assert.equal(providerBody.model, 'gpt-5.6-sol');
    assert.deepEqual(providerBody.reasoning, { effort: 'high' });
    assert.deepEqual(providerBody.prompt_cache_options, { mode: 'implicit', ttl: '12h' });
    assert.deepEqual(providerBody.text, { verbosity: 'medium' });
    assert.equal(providerBody.store, false);
    assert.equal(providerBody.max_output_tokens, 4000);
    assert.equal(providerBody.messages, undefined);

    const browserBody = JSON.parse(result.body);
    assert.equal(browserBody.message, 'The room is smaller, but the fire fits.');
    assert.equal(browserBody.choices[0].message.content, browserBody.message);
  });
});

test('invalid or absent settings fall back to Medium reasoning and High verbosity', async () => {
  await withMockFetch(async calls => {
    const result = await ordinaryProxy.handler(makeEvent({
      messages: [{ role: 'user', content: 'Hello' }],
      reasoningEffort: 'surprise-me',
      verbosity: 'enormous'
    }));

    assert.equal(result.statusCode, 200);
    const providerBody = JSON.parse(calls[0].options.body);
    assert.deepEqual(providerBody.reasoning, { effort: 'medium' });
    assert.deepEqual(providerBody.text, { verbosity: 'high' });
  });
});

test('model selection remains server-side and applies known capability presets', () => {
  const gpt56 = modelConfig.buildResponseRequest({
    messages: [{ role: 'user', content: 'Hello' }],
    reasoningEffort: 'max',
    verbosity: 'medium'
  }, { OPENAI_MODEL: 'gpt-5.6-sol' });
  assert.equal(gpt56.model, 'gpt-5.6-sol');
  assert.deepEqual(gpt56.reasoning, { effort: 'max' });
  assert.deepEqual(gpt56.text, { verbosity: 'medium' });

  const gpt55 = modelConfig.buildResponseRequest({
    messages: [],
    reasoningEffort: 'max',
    verbosity: 'high'
  }, { OPENAI_MODEL: 'gpt-5.5' });
  assert.equal(gpt55.model, 'gpt-5.5');
  assert.deepEqual(gpt55.reasoning, { effort: 'medium' });
  assert.deepEqual(gpt55.text, { verbosity: 'high' });

  const gpt51 = modelConfig.buildResponseRequest({
    messages: [],
    reasoningEffort: 'none',
    verbosity: 'low'
  }, { OPENAI_MODEL: 'gpt-5.1' });
  assert.equal(gpt51.model, 'gpt-5.1');
  assert.deepEqual(gpt51.reasoning, { effort: 'none' });
  assert.deepEqual(gpt51.text, { verbosity: 'low' });

  const gpt41 = modelConfig.buildResponseRequest({
    messages: [],
    reasoningEffort: 'high',
    verbosity: 'high'
  }, { OPENAI_MODEL: 'gpt-4.1' });
  assert.equal(gpt41.model, 'gpt-4.1');
  assert.equal(gpt41.reasoning, undefined);
  assert.equal(gpt41.text, undefined);

  const gpt4o = modelConfig.buildResponseRequest({
    messages: [],
    reasoningEffort: 'high',
    verbosity: 'high'
  }, { OPENAI_MODEL: 'gpt-4o-2024-11-20' });
  assert.equal(gpt4o.model, 'gpt-4o-2024-11-20');
  assert.equal(gpt4o.reasoning, undefined);
  assert.equal(gpt4o.text, undefined);
});

test('all five documented OpenAI routes have explicit capability presets', () => {
  for (const model of ['gpt-4o', 'gpt-4.1', 'gpt-5.1', 'gpt-5.5', 'gpt-5.6-sol']) {
    assert.equal(Object.hasOwn(modelConfig.MODEL_PRESETS, model), true, `${model} preset missing`);
  }
});

test('unknown compatible model IDs use conservative defaults with explicit capability overrides', () => {
  const conservative = modelConfig.buildResponseRequest({
    messages: [],
    reasoningEffort: 'high',
    verbosity: 'high'
  }, { OPENAI_MODEL: 'gpt-future-example' });
  assert.equal(conservative.model, 'gpt-future-example');
  assert.equal(conservative.reasoning, undefined);
  assert.equal(conservative.text, undefined);

  const enabled = modelConfig.buildResponseRequest({
    messages: [],
    reasoningEffort: 'high',
    verbosity: 'low'
  }, {
    OPENAI_MODEL: 'gpt-future-example',
    OPENAI_MODEL_SUPPORTS_REASONING: 'true',
    OPENAI_REASONING_EFFORTS: 'low,medium,high',
    OPENAI_MODEL_SUPPORTS_VERBOSITY: 'true',
    OPENAI_MAX_OUTPUT_TOKENS: '8000'
  });
  assert.deepEqual(enabled.reasoning, { effort: 'high' });
  assert.deepEqual(enabled.text, { verbosity: 'low' });
  assert.equal(enabled.max_output_tokens, 8000);
});

test('invalid server model IDs fail closed', () => {
  assert.throws(
    () => modelConfig.getModelConfig({ OPENAI_MODEL: 'https://untrusted.example/model' }),
    /invalid model ID/i
  );
});

test('provider errors keep their status and an empty successful response fails closed', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: false,
      status: 429,
      json: async () => ({ error: { message: 'Rate limited' } })
    });
    const refused = await ordinaryProxy.handler(makeEvent({ messages: [] }));
    assert.equal(refused.statusCode, 429);

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ model: 'gpt-5.6-sol', output: [] })
    });
    const empty = await ordinaryProxy.handler(makeEvent({ messages: [] }));
    assert.equal(empty.statusCode, 502);
    assert.match(JSON.parse(empty.body).error, /no assistant message/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Password + KV proxy preserves authentication and sends the same voice controls', async () => {
  const previousSecret = process.env.AUTH_SESSION_SECRET;
  process.env.AUTH_SESSION_SECRET = 'test-only-secret';
  try {
    let fetchCalled = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error('Unauthorised request reached provider');
    };
    const denied = await kvProxy.handler(makeEvent({ messages: [] }));
    globalThis.fetch = originalFetch;
    assert.equal(denied.statusCode, 401);
    assert.equal(fetchCalled, false);

    await withMockFetch(async calls => {
      const accepted = await kvProxy.handler(makeEvent({
        messages: [{ role: 'user', content: 'Hello' }],
        reasoningEffort: 'medium',
        verbosity: 'high'
      }, { authenticated: true }));

      assert.equal(accepted.statusCode, 200);
      const providerBody = JSON.parse(calls[0].options.body);
      assert.deepEqual(providerBody.reasoning, { effort: 'medium' });
      assert.deepEqual(providerBody.text, { verbosity: 'high' });
    });
  } finally {
    if (previousSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = previousSecret;
  }
});

test('both interfaces expose and send voice and cache controls', async () => {
  const paths = [
    './index.html',
    './Password + KV Sync - Activate Later/index.html'
  ];

  for (const path of paths) {
    const html = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.match(html, /id="reasoning-effort-select"/);
    assert.match(html, /const DEFAULT_REASONING_EFFORT = 'medium';/);
    assert.match(html, /id="verbosity-select"/);
    assert.match(html, /const DEFAULT_VERBOSITY = 'high';/);
    assert.match(html, /verbosity: getTextVerbosity\(\)/);
    assert.match(html, /id="prompt-cache-select"/);
    assert.match(html, /const DEFAULT_PROMPT_CACHE_MODE = '12h';/);
    assert.match(html, /value="12h" selected>12 hours — best for regular companion use/);
    assert.match(html, /promptCacheMode: getPromptCacheMode\(\)/);
    assert.match(html, /localTimeContext: getLocalTimeContext\(\)/);
    assert.match(html, /data\.message \|\| data\.choices\?\.\[0\]\?\.message\?\.content/);
  }
});

test('ordinary and Password + KV deployments use identical model configuration', async () => {
  const [ordinary, secure] = await Promise.all([
    readFile(new URL('./netlify/functions/openai-model-config.js', import.meta.url), 'utf8'),
    readFile(new URL('./Password + KV Sync - Activate Later/netlify/functions/openai-model-config.js', import.meta.url), 'utf8')
  ]);
  assert.equal(secure, ordinary);
});

test('both proxies reject requests without a messages array', async () => {
  const ordinary = await ordinaryProxy.handler(makeEvent({}));
  assert.equal(ordinary.statusCode, 400);

  const previousSecret = process.env.AUTH_SESSION_SECRET;
  process.env.AUTH_SESSION_SECRET = 'test-only-secret';
  try {
    const kv = await kvProxy.handler(makeEvent({}, { authenticated: true }));
    assert.equal(kv.statusCode, 400);
  } finally {
    if (previousSecret === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = previousSecret;
  }
});

test('the distribution pack is standalone rather than an existing-user change bundle', async () => {
  const names = await readdir(new URL('.', import.meta.url));
  assert.equal(names.some(name => /recipient email|upgrade instructions/i.test(name)), false);

  const readmes = await Promise.all([
    readFile(new URL('./README.txt', import.meta.url), 'utf8'),
    readFile(new URL('./Password + KV Sync - Activate Later/README.txt', import.meta.url), 'utf8')
  ]);
  for (const readme of readmes) {
    assert.doesNotMatch(readme, /v1\.1/i);
    assert.doesNotMatch(readme, /what (?:version )?1\.1 changes/i);
  }
});

test('every local manifest file reference exists and is included in the release package', () => {
  assert.doesNotThrow(() => releaseFiles.assertManifestAssetsIncluded());
  const assets = releaseFiles.manifestAssetPaths().map(({ assetPath }) => assetPath);
  assert.deepEqual(assets, [
    'index.html',
    'pwa-icon.png',
    'Password + KV Sync - Activate Later/index.html',
    'Password + KV Sync - Activate Later/pwa-icon.png'
  ]);
});

test('a fresh device restores KV threads before creating a blank local thread', async () => {
  const html = await readFile(
    new URL('./Password + KV Sync - Activate Later/index.html', import.meta.url),
    'utf8'
  );
  const start = html.indexOf('async function loadThreads()');
  const end = html.indexOf('\nfunction saveThreads()', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const body = html.slice(start, end);
  const restore = body.indexOf('await restoreThreadsFromKV(false)');
  const blank = body.indexOf('const firstThread = makeThread();');
  assert.notEqual(restore, -1);
  assert.notEqual(blank, -1);
  assert.ok(restore < blank, 'KV restore must happen before blank-thread creation');

  const blankBranchStart = body.indexOf('if (Object.keys(threads).length === 0)', restore);
  const currentThreadRepair = body.indexOf('if (!currentThreadId || !threads[currentThreadId])');
  assert.doesNotMatch(body.slice(blankBranchStart, currentThreadRepair), /\breturn\s*;/u);
});

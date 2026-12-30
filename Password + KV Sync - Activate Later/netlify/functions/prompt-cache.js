'use strict';

const PROMPT_CACHE_MODES = new Set(['automatic', '30m', '12h', 'split']);

function normalisePromptCacheMode(value) {
  const mode = value || '12h';
  if (!PROMPT_CACHE_MODES.has(mode)) throw new RangeError('Invalid prompt cache mode');
  return mode;
}

function asInputTextMessage(message) {
  if (Array.isArray(message.content)) return { role: message.role, content: message.content.map(block => ({ ...block })) };
  const type = message.role === 'assistant' ? 'output_text' : 'input_text';
  return { role: message.role, content: [{ type, text: String(message.content ?? '') }] };
}

function addBreakpoint(message, ttl) {
  const copy = asInputTextMessage(message);
  for (let index = copy.content.length - 1; index >= 0; index -= 1) {
    const block = copy.content[index];
    if (!['input_text', 'output_text', 'input_image', 'input_file'].includes(block.type)) continue;
    copy.content[index] = { ...block, prompt_cache_breakpoint: { mode: 'explicit', ...(ttl ? { ttl } : {}) } };
    return copy;
  }
  throw new RangeError('A cache breakpoint needs a supported content block');
}

function buildPromptCacheRequest(messages, promptCacheMode, localTimeContext, dynamicContext = []) {
  const mode = normalisePromptCacheMode(promptCacheMode);
  const input = messages.map(message => ({ role: message.role, content: message.content }));
  const originalCurrentUserIndex = input.findLastIndex(message => message.role === 'user');
  const timeContext = String(localTimeContext || '').trim().slice(0, 1000);
  if (mode === 'split') {
    const stablePromptIndex = input.findIndex(message => ['system', 'developer'].includes(message.role));
    if (stablePromptIndex < 0) throw new RangeError('Split caching needs a companion prompt');
    input[stablePromptIndex] = addBreakpoint(input[stablePromptIndex], '12h');
    const historyEndIndex = originalCurrentUserIndex - 1;
    if (historyEndIndex > stablePromptIndex) input[historyEndIndex] = addBreakpoint(input[historyEndIndex]);
  }
  let currentUserIndex = input.findLastIndex(message => message.role === 'user');
  if (currentUserIndex >= 0 && Array.isArray(dynamicContext) && dynamicContext.length) {
    const safeDynamicContext = dynamicContext
      .filter(message => message && ['system', 'developer', 'user'].includes(message.role))
      .map(message => ({ role: message.role, content: message.content }));
    input.splice(currentUserIndex, 0, ...safeDynamicContext);
  }
  currentUserIndex = input.findLastIndex(message => message.role === 'user');
  if (timeContext && currentUserIndex >= 0) input.splice(currentUserIndex, 0, { role: 'developer', content: timeContext });
  const promptCacheOptions = mode === 'automatic' ? null : mode === 'split'
    ? { mode: 'explicit', ttl: '30m' }
    : { mode: 'implicit', ttl: mode };
  return { input, ...(promptCacheOptions ? { prompt_cache_options: promptCacheOptions } : {}) };
}

module.exports = { buildPromptCacheRequest, normalisePromptCacheMode };

import { test } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/telegram.js';

function response() {
  return { code: 200, status(code) { this.code = code; return this; }, end() { return this; }, json(body) { this.body = body; return this; } };
}
test('accepts configured secrets with copy-paste whitespace and legacy Notion key', async () => {
  process.env.TELEGRAM_WEBHOOK_SECRET = ' test-secret\n';
  process.env.TELEGRAM_BOT_TOKEN = 'bot';
  process.env.TELEGRAM_CHAT_ID = '123';
  delete process.env.NOTION_API_KEY;
  process.env.NOITON_API_KEY = 'legacy-token';
  const res = response();
  await handler({method:'POST', headers:{'x-telegram-bot-api-secret-token':'test-secret'},body:{}},res);
  assert.equal(res.code,200);
});
test('rejects missing and incorrect webhook secrets', async () => {
  for (const secret of [undefined,'wrong']) {
    const res = response();
    await handler({method:'POST',headers:{'x-telegram-bot-api-secret-token':secret},body:{}},res);
    assert.equal(res.code,403);
  }
});
test('ignores callbacks outside the configured private chat without upstream requests', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('Unauthorized callback reached upstream'); };
  try {
    for (const chat of [{type:'group',id:123},{type:'private',id:456}]) {
      const res = response();
      await handler({method:'POST',headers:{'x-telegram-bot-api-secret-token':'test-secret'},body:{callback_query:{message:{chat},from:{id:123},data:'d:40ed6f67-939b-8139-aa5a-ca3dcc043403'}}},res);
      assert.equal(res.code,200);
    }
  } finally { globalThis.fetch = original; }
});
test('authorized Done callback updates Notion and acknowledges Telegram', async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({url, ...options});
    return {ok:true,status:200,json:async () => url.includes('api.notion.com') && options.method === 'GET'
      ? {parent:{type:'data_source_id',data_source_id:'421d6f67-939b-831f-9681-07cf1a2a96d0'},properties:{}}
      : {ok:true}};
  };
  try {
    const res = response();
    await handler({method:'POST',headers:{'x-telegram-bot-api-secret-token':'test-secret'},body:{callback_query:{id:'callback',message:{chat:{type:'private',id:123}},from:{id:123},data:'d:40ed6f67-939b-8139-aa5a-ca3dcc043403'}}},res);
    assert.equal(res.code,200);
    assert.deepEqual(JSON.parse(requests.find(r => r.method === 'PATCH').body).properties,{Status:{select:{name:'Done'}},Completed:{checkbox:true}});
    assert.equal(requests[0].headers.Authorization,'Bearer legacy-token');
    assert.ok(requests.some(r => r.url.endsWith('/answerCallbackQuery')));
  } finally { globalThis.fetch = original; }
});

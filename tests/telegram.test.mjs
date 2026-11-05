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

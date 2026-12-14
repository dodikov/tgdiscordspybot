const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTurn } = require('node:timers/promises');
const tmi = require('tmi.js');

test('service starts, receives a command and flushes pending state before shutdown', async t => {
  Object.assign(process.env, {
    PORT: '0', TELEGRAM_TOKEN: 'fixture', ALLOWED_USER_ID: '42',
    GIST_ID: 'fixture', GITHUB_TOKEN: 'fixture', GIST_FILENAME: 'targets.json', DISABLE_SELF_PING: 'true'
  });
  let connected = false;
  t.mock.method(tmi.Client.prototype, 'connect', async function () {
    connected = this.emit('connected');
  });
  const sent = [], patches = [];
  let receive;
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url.startsWith('https://api.github.com/')) {
      if (options.method === 'PATCH') patches.push(JSON.parse(options.body).files);
      return Response.json({ files: { 'targets.json': { content: '{"twitch":[],"steam":[]}' } } });
    }
    if (url.endsWith('/getUpdates')) {
      return new Promise((resolve, reject) => {
        receive = resolve;
        options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    if (url.endsWith('/sendMessage')) {
      sent.push(JSON.parse(options.body));
      return Response.json({ ok: true, result: {} });
    }
    throw new Error('unexpected request');
  });
  const service = require('../steam');
  try {
    await service.start(() => 'disabled');
    receive(Response.json({ ok: true, result: [{ update_id: 7, message: { chat: { id: 42 }, text: '/pause' } }] }));
    await nextTurn();
  } finally {
    await service.stop();
  }
  assert.match(sent[0].text, /Сервис запущен/);
  assert.equal(connected, true);
  assert.equal(patches.length, 1);
  assert.equal(JSON.parse(patches[0]['targets.json'].content).paused, true);
  assert.equal(JSON.parse(patches[0]['targets.json.runtime.json'].content).stopped, true);
});

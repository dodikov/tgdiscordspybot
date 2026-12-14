const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { Store } = require('../storage');
const { Telegram } = require('../telegram');
const { createMonitor } = require('../monitoring');

test('HTTP probes distinguish HEAD, GET, self, dependency failures and a stalled loop', async t => {
  const messages = [];
  const bot = { pollStatus: 'ok', lastPoll: Date.now(), delivery: 'ok', sendMessage: (_, s) => messages.push(s) };
  const store = { data: {}, runtime: {}, status: 'ok', save() {} };
  const monitor = createMonitor({ store, bot, components: () => ({}), env: { PORT: '0' } });
  const server = monitor.listen();
  t.after(() => monitor.close());
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  await fetch(`${url}/ping`, { method: 'HEAD', headers: { 'User-Agent': 'UptimeRobot/2.0' } });
  await fetch(`${url}/ping?source=cron`);
  await monitor.selfPing(url);
  for (const key of ['self', 'cron-job.org', 'uptimerobot']) assert.equal(monitor.pings[key].ok, 1);
  assert.equal(monitor.pings.other.ok, 0);
  monitor.pings['cron-job.org'].last -= 800000;
  monitor.check();
  monitor.check();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /cron-job/);
  await fetch(`${url}/ping?source=cron`);
  monitor.check();
  assert.equal(messages.length, 2);
  assert.match(messages[1], /снова/);
  store.status = 'error';
  monitor.check();
  bot.delivery = 'error';
  monitor.check();
  monitor.check();
  assert.equal(messages.length, 4);
  assert.match(messages[2], /storage/);
  assert.match(messages[3], /delivery/);
  store.status = 'ok';
  monitor.check();
  assert.match(messages[4], /✅ storage/);
  const degraded = await fetch(`${url}/health`);
  assert.equal(degraded.status, 200);
  assert.equal((await degraded.json()).status, 'degraded');
  bot.lastPoll -= 120000;
  assert.equal((await fetch(`${url}/health`)).status, 503);
  assert.equal((await fetch(`${url}/ping`)).status, 200);
});

test('Gist errors and invalid responses cannot trigger an empty PATCH', async t => {
  const store = new Store({ GIST_ID: 'fixture', GITHUB_TOKEN: 'fixture' });
  const failures = [new Response(null, { status: 503 }), Response.json({ files: { 'targets.json': { content: '{}' } } }),
    Response.json({ files: { 'targets.json': { truncated: true, content: '[]' } } })];
  const requests = [];
  t.mock.method(global, 'fetch', async (_, options) => {
    requests.push(options.method);
    return failures.shift() || Response.json({ files: { 'targets.json': { content: '[]' } } });
  });
  while (failures.length) {
    await assert.rejects(store.load());
    assert.throws(() => store.save());
    await store.flush();
  }
  const config = await store.load();
  config.paused = true;
  store.save();
  await store.flush();
  assert.deepEqual(requests, ['GET', 'GET', 'GET', 'GET', 'PATCH']);
});

test('changes during a Gist write survive shutdown and writes never overlap', async t => {
  const store = new Store({ GIST_ID: 'fixture', GITHUB_TOKEN: 'fixture' });
  store.data = { twitch: [], steam: [] };
  const writes = [];
  let finish;
  t.mock.method(store, 'request', async files => {
    writes.push(JSON.parse(files['targets.json'].content));
    if (writes.length === 1) await new Promise(resolve => { finish = resolve; });
  });
  store.save();
  const writing = store.flush();
  store.data.paused = true;
  store.save();
  const closing = store.flush();
  assert.equal(writes.length, 1);
  finish();
  await Promise.all([writing, closing]);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].paused, true);
});

test('writing the last heartbeat never overwrites targets modified by another instance', async t => {
  const store = new Store({ GIST_ID: 'fixture', GITHUB_TOKEN: 'fixture' });
  store.data = { twitch: [], steam: [] };
  const request = t.mock.method(store, 'request', async () => {});
  store.runtime.lastAlive = Date.now();
  store.save(true);
  await store.flush();
  assert.deepEqual(Object.keys(request.mock.calls[0].arguments[0]), ['targets.json.runtime.json']);
});

test('Telegram respects retry_after, restores pending notifications, drops confirmed ones', async t => {
  const store = { data: {}, save() {} };
  const bot = new Telegram('fixture', 1, store);
  const http = t.mock.method(global, 'fetch', async () => Response.json({ ok: false, parameters: { retry_after: 40 } }, { status: 429 }));
  bot.notify('pending event');
  await nextTurn();
  assert.ok(bot.nextSend - Date.now() > 38000);
  await bot.close();
  assert.ok(store.data.outbox && !store.data.outbox.includes('pending event'));
  const sent = [];
  http.mock.mockImplementation(async (_, options) => {
    sent.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: {} });
  });
  const restored = new Telegram('fixture', 1, store);
  restored.restore();
  await restored.sending;
  assert.deepEqual(sent, ['pending event']);
  assert.equal(store.data.outbox, undefined);
  await restored.close();
});

test('only diagnostics are accepted while configuration is unavailable', async t => {
  const bot = new Telegram('fixture', 1, {});
  const seen = [];
  bot.onText(/.*/, msg => seen.push(msg.text));
  t.mock.method(bot, 'sendMessage', () => {});
  let count = 0;
  t.mock.method(bot, 'call', async () => {
    if (count++) { bot.controller.abort(); return []; }
    return ['/health', '/add', '/test', '/test'].map((text, index) => ({
      update_id: index, message: { chat: { id: index === 3 ? 2 : 1 }, text }
    }));
  });
  await bot.poll();
  assert.deepEqual(seen, ['/health', '/test']);
});

test('Steam parsers reject error pages while preserving explicit offline/online states', () => {
  process.env.TELEGRAM_TOKEN = 'fixture';
  process.env.ALLOWED_USER_ID = '1';
  const { parseSteamHtml, parseSteamMiniprofile, parseSteamXml } = require('../steam');
  const id = '76561198000000000';
  for (const parse of [parseSteamHtml, parseSteamMiniprofile, parseSteamXml]) {
    assert.equal(parse('<html>Service unavailable</html>', id), null);
  }
  assert.equal(parseSteamHtml('<div class="profile_in_game persona offline">', id).isOnline, false);
  assert.equal(parseSteamMiniprofile('<span class="persona online">player</span>', id).isOnline, true);
  assert.equal(parseSteamXml(`<steamID64>${id}</steamID64><onlineState>online</onlineState>`, id).isOnline, true);
});

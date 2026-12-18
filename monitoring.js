const express = require('express');
const { randomUUID } = require('node:crypto');

function log(event, fields = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

function duration(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 3600)}ч ${Math.floor(seconds / 60) % 60}м ${seconds % 60}с`;
}

function createMonitor({ store, bot, components, env = process.env }) {
  const app = express();
  const start = Date.now();
  const selfId = randomUUID();
  const sources = ['cron-job.org', 'uptimerobot', 'self', 'other'];
  const pings = Object.fromEntries(sources.map(name => [name, { ok: 0, failed: 0, last: null }]));
  const expected = (env.EXPECTED_PINGERS ?? 'cron-job.org,uptimerobot').toLowerCase().split(',')
    .map(name => name.trim()).filter(name => sources.slice(0, 2).includes(name));
  const gap = Math.max(1, Number(env.PING_ALERT_MINUTES) || 12) * 60000;
  const missing = new Set();
  const incidents = new Set();
  const timers = [];
  let server;
  let stopping = false;
  const tell = text => bot.sendMessage(bot.chat, text);

  function identify(req) {
    if (req.get('X-Self-Ping') === selfId) return 'self';
    const ua = req.get('user-agent') || '';
    if (req.query.source === 'uptimerobot' || /uptimerobot/i.test(ua)) return 'uptimerobot';
    if (req.query.source === 'cron' || /cron-job\.org/i.test(ua)) return 'cron-job.org';
    return 'other';
  }

  function record(source, ok, method) {
    const stats = pings[source];
    stats[ok ? 'ok' : 'failed']++;
    if (ok) stats.last = Date.now();
    log('ping', { source, method, ...stats, success: ok });
  }

  function check(now = Date.now()) {
    for (const name of expected) {
      const late = now - (pings[name].last || start) > gap;
      if (late && !missing.has(name)) {
        missing.add(name);
        tell(`⚠️ ${name} не обращался к приложению более ${gap / 60000} мин.`);
      } else if (!late && missing.delete(name)) {
        tell(`✅ ${name} снова обращается к приложению.`);
      }
    }
    const current = snapshot(now);
    const changes = [];
    for (const [name, state] of Object.entries(current.checks)) {
      if (name === 'external' || name === 'telegram' || name === 'steam') continue;
      const failed = ['error', 'unknown', 'disconnected', 'stalled'].includes(state);
      if (failed && !incidents.has(name)) {
        incidents.add(name);
        // loadTargets already sends the initial storage error immediately.
        if (name !== 'storage' || store.data) changes.push(`⚠️ ${name} — ${state}`);
      } else if (!failed && incidents.delete(name)) {
        changes.push(`✅ ${name} — ${state}`);
      }
    }
    if (changes.length) {
      log('health', current);
      tell(`${changes.join('\n')}\nПодробности в /health.`);
    }
  }

  function snapshot(now = Date.now()) {
    const extra = components(now);
    const stale = bot.pollStatus === 'ok' && now - bot.lastPoll > 90000;
    const checks = {
      storage: store.status, telegram: stale ? 'stalled' : bot.pollStatus,
      delivery: bot.delivery, external: missing.size ? 'missing' : 'ok', ...extra
    };
    const bad = Object.values(checks).some(s => ['error', 'missing', 'disconnected', 'unknown'].includes(s));
    const stalled = Object.values(checks).includes('stalled');
    const starting = !store.data || Object.values(checks).includes('starting');
    const status = stopping || stalled ? 'unhealthy' : bad ? 'degraded' : starting ? 'starting' : 'ok';
    return { status, uptime: Math.floor((now - start) / 1000), checks, timestamp: new Date(now).toISOString() };
  }

  function report() {
    const now = Date.now();
    const age = time => time ? `${duration(now - time)} назад` : 'нет данных';
    const state = snapshot(now);
    return [
      `Сервис — ${state.status} • ${duration(now - start)}`,
      ...Object.entries(state.checks).map(([key, value]) => `${key} — ${value}`),
      `Запусков — ${store.runtime.starts ?? '—'}`,
      `Память Node.js — ${Math.round(process.memoryUsage().rss / 1048576)} МБ`,
      `Очередь Telegram — ${bot.queue.length}`,
      `Ответ Telegram — ${age(bot.lastPoll)}`,
      `Сохранение или загрузка — ${age(store.lastSync)}`,
      `Уведомления — ${store.data?.paused ? 'на паузе' : 'включены'}`,
      `Тихие часы — ${store.data?.quiet?.join('–') || 'выключены'} UTC`,
      'Пинги с запуска (успех / ошибка)',
      ...Object.entries(pings).map(([key, p]) => `${key} — ${p.ok} / ${p.failed} • ${age(p.last)}`)
    ].join('\n');
  }

  app.disable('etag');
  app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.all(['/', '/ping', '/health'], (req, res) => {
    const source = identify(req);
    if (source !== 'self' && (source !== 'other' || req.path !== '/health')) {
      res.once('close', () => record(source, res.writableFinished && res.statusCode === 200, req.method));
    }
    if (req.path === '/health') {
      const state = snapshot();
      return res.status(state.status === 'unhealthy' ? 503 : 200).json(state);
    }
    if (req.path === '/') return res.send('Tracker web service is running');
    res.json({ status: 'ok', uptime: Math.floor((Date.now() - start) / 1000), timestamp: new Date().toISOString() });
  });

  async function selfPing(url) {
    let ok = false;
    try {
      const res = await fetch(new URL('/ping', url), {
        headers: { 'X-Self-Ping': selfId }, signal: AbortSignal.timeout(15000), redirect: 'error'
      });
      ok = res.ok && (await res.json()).status === 'ok';
      if (!ok) log('self-ping-http', { status: res.status });
    } catch (error) { log('self-ping-error', { error: error.name }); }
    record('self', ok, 'GET');
  }

  function heartbeat() {
    if (!store.data) return;
    store.runtime.lastAlive = Date.now();
    store.runtime.stopped = stopping;
    store.save(true);
  }

  function ready() {
    const { lastAlive, stopped } = store.runtime;
    store.runtime.starts = (store.runtime.starts || 0) + 1;
    const interval = lastAlive && lastAlive < start
      ? `\n${stopped ? 'Со штатной остановки' : 'С последней отметки активности'} до старта прошло ${duration(start - lastAlive)}.` : '';
    heartbeat();
    timers.push(setInterval(heartbeat, 5 * 60000));
    tell(`🔄 Сервис запущен. Конфигурация загружена (${store.status}).${interval}`);
  }

  function listen() {
    server = app.listen(Number(env.PORT || 3000), () => log('listening', { port: server.address().port }));
    timers.push(setInterval(check, 30000));
    const url = env.RENDER_EXTERNAL_URL || env.APP_URL;
    if (url && env.DISABLE_SELF_PING !== 'true') timers.push(setInterval(() => selfPing(url), 10 * 60000));
    return server;
  }

  function close() {
    stopping = true;
    timers.forEach(clearInterval);
    server?.close();
    heartbeat();
  }
  return { app, check, report, snapshot, pings, listen, ready, close, selfPing };
}

module.exports = { createMonitor, log, duration };

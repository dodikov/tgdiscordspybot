const { setTimeout: sleep } = require('node:timers/promises');
const { createCipheriv, createDecipheriv, randomBytes, scryptSync } = require('node:crypto');

// Keep queued message contents out of Gist history in plaintext. Bind the
// queue to this bot and recipient, including when a Gist is reused.
function queueCodec(token, chat) {
  const key = scryptSync(token, `tracker-outbox-v1/${chat}`, 32);
  return {
    encode(items) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(JSON.stringify(items)), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    decode(text) {
      const bytes = Buffer.from(text, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
    }
  };
}

class Telegram {
  constructor(token, chat, store) {
    this.token = token;
    this.chat = chat;
    this.store = store;
    this.codec = queueCodec(token, chat);
    this.handlers = [];
    this.queue = [];
    this.controller = new AbortController();
    this.pollStatus = 'starting';
    this.delivery = 'idle';
    this.nextSend = 0;
  }

  restore() {
    const data = this.store.data;
    if (data.outbox) {
      try {
        this.queue.push(...this.codec.decode(data.outbox));
      } catch {
        console.error('[Telegram] Cannot decrypt saved messages after a bot or recipient change');
        this.delivery = 'error';
      }
    }
    this.kick();
  }

  persist() {
    if (!this.store.data) return;
    const pending = this.queue.filter(item => item.notification);
    if (pending.length) this.store.data.outbox = this.codec.encode(pending);
    else delete this.store.data.outbox;
    this.store.save();
  }

  async call(method, payload, timeout) {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(timeout)])
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) {
      const error = new Error('Telegram request failed');
      error.status = result?.error_code || (response.ok ? 502 : response.status);
      error.wait = Number(result?.parameters?.retry_after || 0) * 1000;
      throw error;
    }
    return result.result;
  }

  onText(pattern, handler) { this.handlers.push({ pattern, handler }); }
  on(event, handler) {
    if (event === 'message') this.onText(/^[^/]/, handler);
  }

  async poll() {
    let offset = 0, failures = 0;
    const { signal } = this.controller;
    while (!signal.aborted) {
      try {
        const updates = await this.call('getUpdates', { timeout: 25, offset, allowed_updates: ['message'] }, 35000);
        this.lastPoll = Date.now();
        this.pollStatus = 'ok';
        failures = 0;
        for (const update of updates) {
          offset = update.update_id + 1;
          const msg = update.message;
          if (msg?.chat?.id !== this.chat || !msg.text) continue;
          if (!this.store.data && !/^\/(health|test)$/.test(msg.text)) {
            this.sendMessage(this.chat, 'Идёт загрузка настроек. Повтори команду позже. Доступны /health и /test.');
            continue;
          }
          for (const { pattern, handler } of this.handlers) {
            const match = msg.text.match(pattern);
            if (match) {
              Promise.resolve().then(() => handler(msg, match)).catch(err => console.error('[Telegram] Command failed', err.name));
              break;
            }
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        this.pollStatus = 'error';
        console.error('[Telegram] Poll failed', error.status || error.name);
        const delay = Math.max(error.wait || 0, Math.min(60000, 1000 * 2 ** failures++));
        await sleep(delay, undefined, { signal }).catch(() => {});
      }
    }
  }

  sendMessage(chat, text, options = {}) {
    if (chat !== this.chat) return false;
    return this.enqueue({ text, parse_mode: options.parse_mode });
  }

  notify(text) {
    if (this.controller.signal.aborted) return false;
    if (this.store.data?.paused || this.quiet()) return true;
    return this.enqueue({ text, parse_mode: 'HTML', notification: true });
  }

  quiet(now = new Date()) {
    const range = this.store.data?.quiet;
    if (!range) return false;
    const [from, until] = range;
    const hour = now.getUTCHours();
    return from < until ? hour >= from && hour < until : hour >= from || hour < until;
  }

  enqueue(item) {
    if (this.queue.length >= 200) {
      console.error('[Telegram] Queue full');
      this.delivery = 'error';
      return false;
    }
    this.queue.push(item);
    if (item.notification) this.persist();
    this.kick();
    return true;
  }

  kick() {
    if (this.sending || !this.queue.length || this.controller.signal.aborted) return;
    this.sending = this.drain().finally(() => {
      this.sending = null;
      this.kick();
    });
  }

  async drain() {
    const { signal } = this.controller;
    while (this.queue.length && !signal.aborted) {
      const item = this.queue[0];
      if (this.nextSend > Date.now()) {
        await sleep(this.nextSend - Date.now(), undefined, { signal }).catch(() => {});
        if (signal.aborted) break;
      }
      try {
        await this.call('sendMessage', { chat_id: this.chat, text: item.text, parse_mode: item.parse_mode }, 12000);
        this.delivery = 'ok';
        this.lastSent = Date.now();
        this.nextSend = Date.now() + 1050;
      } catch (error) {
        if (signal.aborted) break;
        this.delivery = 'error';
        item.attempts = (item.attempts || 0) + 1;
        const retryable = !error.status || [408, 429].includes(error.status) || error.status >= 500;
        console.error('[Telegram] Send failed', error.status || error.name, 'attempt', item.attempts);
        if (retryable) {
          this.nextSend = Date.now() + Math.max(error.wait || 0, Math.min(60000, 1000 * 2 ** Math.min(item.attempts, 6)));
        }
        if (retryable && (item.notification || item.attempts < 3)) {
          continue;
        }
      }
      this.queue.shift();
      if (item.notification) this.persist();
    }
  }

  async close() {
    this.controller.abort();
    await this.sending;
  }
}

module.exports = { Telegram };

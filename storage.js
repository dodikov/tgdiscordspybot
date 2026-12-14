const fs = require('node:fs');

function parseConfig(text) {
  const data = JSON.parse(text);
  const config = Array.isArray(data) ? { twitch: data, steam: [] } : data;
  if (!Array.isArray(config?.twitch) || !Array.isArray(config.steam) ||
      config.twitch.some(t => !t?.channel || typeof t.channel !== 'string' || typeof t.username !== 'string') ||
      config.steam.some(t => !/^\d{17}$/.test(t?.steamID64) || typeof t.steamID64 !== 'string')) {
    throw new Error('Invalid targets file');
  }
  return config;
}

// Only the file owned by this component is ever patched. A failed GET must
// never turn into a successful write of a new, empty configuration.
class Store {
  constructor(env = process.env, local = './targets.json') {
    this.local = local;
    this.filename = env.GIST_FILENAME || 'targets.json';
    this.runtimeFile = `${this.filename}.runtime.json`;
    this.runtime = {};
    this.id = env.GIST_ID?.trim();
    this.token = env.GITHUB_TOKEN?.trim();
    this.remote = Boolean(this.id || this.token);
    this.status = 'loading';
    this.lastSync = null;
    this.dirty = false;
    this.runtimeDirty = false;
    this.retry = 5000;
  }

  async request(files) {
    const response = await fetch(`https://api.github.com/gists/${this.id}`, {
      method: files ? 'PATCH' : 'GET',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', 'User-Agent': 'Tracker' },
      body: files && JSON.stringify({ files }),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    return response.json();
  }

  async load() {
    let content;
    if (this.remote) {
      if (!this.id || !this.token || this.filename === 'tracking_config.json') throw new Error('Check Gist settings');
      const gist = await this.request();
      if (!gist.files || typeof gist.files !== 'object' || Array.isArray(gist.files) || gist.truncated) throw new Error('Incomplete Gist');
      const file = gist.files[this.filename];
      if (file && (file.truncated || !file.content)) throw new Error('Incomplete Gist file');
      if (!file) console.warn('[Gist] No targets file yet, initializing after successful GET');
      content = file?.content;
      const runtime = gist.files[this.runtimeFile];
      if (runtime?.content && !runtime.truncated) this.readRuntime(runtime.content);
    } else if (fs.existsSync(this.local)) {
      content = fs.readFileSync(this.local, 'utf8');
    }
    if (!this.remote && fs.existsSync(`${this.local}.runtime.json`)) {
      this.readRuntime(fs.readFileSync(`${this.local}.runtime.json`, 'utf8'));
    }
    this.data = content === undefined ? { twitch: [], steam: [] } : parseConfig(content);
    this.status = this.remote ? 'ok' : 'local';
    this.lastSync = Date.now();
    return this.data;
  }

  readRuntime(text) {
    try {
      const { starts, lastAlive, stopped } = JSON.parse(text);
      if (Number.isSafeInteger(starts) && Number.isSafeInteger(lastAlive)) this.runtime = { starts, lastAlive, stopped: stopped === true };
    } catch { console.warn('[Storage] Ignoring unreadable heartbeat'); }
  }

  save(runtimeOnly = false) {
    if (!this.data) throw new Error('Configuration not loaded');
    if (runtimeOnly) this.runtimeDirty = true;
    else this.dirty = true;
    if (!this.timer && !this.writing) this.schedule(1500);
  }

  schedule(delay) {
    this.timer = setTimeout(() => this.flush(), delay);
  }

  async flush() {
    if (this.writing) await this.writing;
    clearTimeout(this.timer);
    this.timer = null;
    if ((!this.dirty && !this.runtimeDirty) || this.writing) return;
    this.writing = this.write();
    await this.writing;
    this.writing = null;
    if ((this.dirty || this.runtimeDirty) && !this.timer) this.schedule(this.status === 'error' ? this.retry : 1500);
  }

  async write() {
    const targets = this.dirty;
    const runtime = this.runtimeDirty;
    this.dirty = false;
    this.runtimeDirty = false;
    try {
      const files = {};
      if (targets) files[this.filename] = { content: JSON.stringify(this.data) };
      if (runtime) files[this.runtimeFile] = { content: JSON.stringify(this.runtime) };
      if (this.remote) {
        await this.request(files);
      } else {
        for (const [name, file] of Object.entries(files)) {
          const path = name === this.filename ? this.local : `${this.local}.runtime.json`;
          fs.writeFileSync(`${path}.tmp`, file.content, { mode: 0o600 });
          fs.renameSync(`${path}.tmp`, path);
        }
      }
      this.status = this.remote ? 'ok' : 'local';
      this.lastSync = Date.now();
      this.retry = 5000;
    } catch (error) {
      this.status = 'error';
      this.dirty ||= targets;
      this.runtimeDirty ||= runtime;
      this.retry = Math.min(this.retry * 2, 300000);
      console.error('[Storage] Save failed, retrying', error.name, error.message.match(/GitHub HTTP \d+/)?.[0] || '');
    }
  }
}

module.exports = { Store, parseConfig };

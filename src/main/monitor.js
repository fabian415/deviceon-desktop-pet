const { EventEmitter } = require('events');

/**
 * 定時輪詢設備異常（emit 'task'）並定時回報狀態（emit 'report'）
 */
class Monitor extends EventEmitter {
  constructor(provider, cfg) {
    super();
    this.provider = provider;
    this.cfg = cfg;
    this.known = new Set();
    this.timers = [];
    // provider 每次查詢完（包括使用者問「哪台有問題？」觸發的查詢）就同步一次，紅點不必等下一次輪詢
    if (typeof provider.on === 'function' && typeof provider.currentIssues === 'function') {
      provider.on('changed', () => this.diff(provider.currentIssues()));
    }
  }

  start() {
    this.timers.push(setInterval(() => this.poll(), this.cfg.pollIntervalSec * 1000));
    this.timers.push(setInterval(() => this.report(), this.cfg.reportIntervalSec * 1000));
    this.timers.push(setTimeout(() => this.report({ greeting: true }), 2500));
  }

  stop() {
    this.timers.forEach((t) => clearInterval(t));
    this.timers = [];
  }

  /** 新出現的異常 emit 'task'；消失的（已解除、已處理、被清除）emit 'cleared'，之後再發生會重新通知 */
  async poll() {
    try {
      this.diff(await this.provider.detectIssues());
    } catch (err) {
      console.error('[monitor] poll failed', err);
    }
  }

  diff(issues) {
    const current = new Set(issues.map((i) => i.id));
    for (const issue of issues) {
      if (this.known.has(issue.id)) continue;
      this.emit('task', issue);
    }
    const cleared = [...this.known].filter((id) => !current.has(id));
    if (cleared.length) this.emit('cleared', cleared);
    this.known = current;
  }

  async report(extra = {}) {
    try {
      const s = await this.provider.summary();
      this.emit('report', { ...s, ...extra });
    } catch (err) {
      console.error('[monitor] report failed', err);
    }
  }
}

module.exports = { Monitor };

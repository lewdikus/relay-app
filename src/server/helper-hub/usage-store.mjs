// Relay's usage store for Yueh Helper (usage per task, agent and computer).
// Mount: new HelperHub({ ..., plugins: [usagePlugin(store)] }). The hub calls plugin.frame() for frame types it does
// not handle and plugin.api() for /v0 routes it does not handle, after its own bearer-token check.
// Every figure carries its basis (measured or estimated) and its source. See ../docs/usage.md.
import fs from 'node:fs';
import path from 'node:path';

export const RUNTIMES = ['claude-code', 'codex', 'agy'];
export const SOURCES = { 'claude-code': 'claude_code_stream_json', codex: 'codex_exec_json', agy: 'agy_run_time' };
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens', 'reasoning_tokens'];
const MAX_PER_HOUR = 2000;
const KEEP_DAYS = 400;
const MAX_PER_COMPUTER = 200_000;   // hard cap on stored records per computer
const FUTURE_SLACK_MS = 86400_000;  // a finish time more than a day ahead is refused
const MAX_INT = Number.MAX_SAFE_INTEGER;

const isInt = (n, max = MAX_INT) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const isStr = (s, max) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
const isoDay = (s) => s.slice(0, 10);
const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s) && !Number.isNaN(Date.parse(s));
const money = (n) => Math.round(n * 1e8) / 1e8;   // dollars to a millionth of a cent

/** Checks one record from a helper. Returns the clean record or a reason code. */
export function checkRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { reason: 'bad_record' };
  const allowed = ['task_id', 'agent_id', 'finished_at', 'runtime', 'source', 'run_seconds', 'models', 'cost_usd', 'cost_basis', 'cost_source'];
  if (Object.keys(r).some((k) => !allowed.includes(k))) return { reason: 'bad_record' };
  if (!isStr(r.task_id, 80) || !/^[A-Za-z0-9._:-]+$/.test(r.task_id)) return { reason: 'bad_task_id' };
  if (typeof r.agent_id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(r.agent_id)) return { reason: 'bad_agent' };
  if (!isIso(r.finished_at)) return { reason: 'bad_time' };
  if (!RUNTIMES.includes(r.runtime) || r.source !== SOURCES[r.runtime]) return { reason: 'bad_source' };
  if (!isInt(r.run_seconds, 7 * 86400)) return { reason: 'bad_record' };
  if (!Array.isArray(r.models) || r.models.length > 20) return { reason: 'bad_record' };
  if (r.runtime === 'agy' && r.models.length) return { reason: 'bad_record' };
  const models = [];
  for (const m of r.models) {
    if (!m || typeof m !== 'object' || !isStr(m.model, 80)) return { reason: 'bad_record' };
    const keys = Object.keys(m);
    if (keys.some((k) => !['model', 'cost_usd', ...TOKEN_FIELDS].includes(k))) return { reason: 'bad_record' };
    const out = { model: m.model };
    for (const t of TOKEN_FIELDS) {
      if (m[t] === null || m[t] === undefined) out[t] = null;
      else if (isInt(m[t], 1e12)) out[t] = m[t];
      else return { reason: 'bad_record' };
    }
    if (m.cost_usd === null || m.cost_usd === undefined) out.cost_usd = null;
    else if (typeof m.cost_usd === 'number' && Number.isFinite(m.cost_usd) && m.cost_usd >= 0 && m.cost_usd <= 10000) out.cost_usd = m.cost_usd;
    else return { reason: 'bad_record' };
    models.push(out);
  }
  const cost = r.cost_usd ?? null;
  if (cost !== null && !(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost <= 10000)) return { reason: 'bad_record' };
  const basis = r.cost_basis ?? null;
  if (![null, 'estimated', 'measured'].includes(basis)) return { reason: 'bad_record' };
  const costSource = r.cost_source ?? null;
  if (costSource !== null && !isStr(costSource, 60)) return { reason: 'bad_record' };
  // Every dollar figure needs an estimated basis and a named source, at task and at model level.
  const anyModelCost = models.some((m) => m.cost_usd !== null);
  if ((cost !== null || anyModelCost) && (basis !== 'estimated' || costSource === null)) return { reason: 'bad_basis' };
  if (cost === null && !anyModelCost && (costSource !== null || basis !== null)) return { reason: 'bad_record' };
  // Task cost from a runtime is an estimate in release 1 (decision 3): plan sign-ins are not billed per token.
  if (basis === 'measured') return { reason: 'bad_basis' };
  return { record: { task_id: r.task_id, agent_id: r.agent_id, finished_at: r.finished_at, runtime: r.runtime, source: r.source,
    run_seconds: r.run_seconds, models, cost_usd: cost, cost_basis: basis, cost_source: costSource } };
}

/** Checks one dated price entry. Prices are in USD per million tokens, with the page they were read from. */
export function checkPrice(p) {
  const ok = p && RUNTIMES.includes(p.runtime) && isStr(p.model, 80) && /^\d{4}-\d{2}-\d{2}$/.test(p.effective_from ?? '')
    && /^\d{4}-\d{2}-\d{2}$/.test(p.read_on ?? '') && isStr(p.source, 300) && p.usd_per_mtok && typeof p.usd_per_mtok === 'object'
    && ['input', 'output', 'cache_read', 'cache_write'].every((k) => typeof p.usd_per_mtok[k] === 'number' && p.usd_per_mtok[k] >= 0 && p.usd_per_mtok[k] < 10000);
  return !!ok;
}

export class UsageStore {
  /**
   * @param {object} o
   * @param {string} [o.file]       JSON store; omit for memory only
   * @param {string} [o.pricesFile] dated price table (JSON list); read at start and on reloadPrices()
   */
  constructor({ file, pricesFile, now = () => Date.now() } = {}) {
    this.file = file;
    this.pricesFile = pricesFile;
    this.now = now;
    this.data = { records: Object.create(null), plans: [] };
    if (file && fs.existsSync(file)) {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!(d && d.records && typeof d.records === 'object' && !Array.isArray(d.records) && Array.isArray(d.plans))) {
        throw new Error('usage store is damaged; refusing to start with an empty one');
      }
      // Null-prototype maps, so a task id such as "constructor" is an ordinary key.
      for (const [cid, recs] of Object.entries(d.records)) this.data.records[cid] = Object.assign(Object.create(null), recs);
      this.data.plans = d.plans;
    }
    this.rate = new Map();
    this.reloadPrices();
  }

  reloadPrices() {
    this.prices = [];
    if (!this.pricesFile || !fs.existsSync(this.pricesFile)) return;
    const list = JSON.parse(fs.readFileSync(this.pricesFile, 'utf8'));
    if (!Array.isArray(list)) throw new Error('price table must be a list');
    this.prices = list.filter(checkPrice);
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /**
   * Stores records from one computer. `agents` is the computer's agent map from the hub; only active agents of
   * that computer are accepted. Returns { stored, duplicate, refused } with task ids.
   */
  add(computerId, agents, records) {
    const out = { stored: [], duplicate: [], refused: [] };
    const store = (this.data.records[computerId] ||= Object.create(null));
    const hour = this.now() - 3600_000;
    const rate = (this.rate.get(computerId) || []).filter((t) => t > hour);
    const added = [];
    // Expired records go first, so a full store makes room before refusing anything.
    const pruned = this.prune();
    let count = Object.keys(store).length;
    for (const raw of records) {
      const tid = typeof raw?.task_id === 'string' ? raw.task_id.slice(0, 80) : null;
      // Validate the record and its agent before anything is acknowledged, duplicates included.
      const { record, reason } = checkRecord(raw);
      if (!record) { if (tid) out.refused.push({ task_id: tid, reason }); continue; }
      if (agents?.[record.agent_id]?.state !== 'active') { out.refused.push({ task_id: tid, reason: 'unknown_agent' }); continue; }
      const finished = Date.parse(record.finished_at);
      if (finished > this.now() + FUTURE_SLACK_MS) { out.refused.push({ task_id: tid, reason: 'bad_time' }); continue; }
      if (finished < this.now() - KEEP_DAYS * 86400_000) { out.refused.push({ task_id: tid, reason: 'too_old' }); continue; }
      if (Object.hasOwn(store, tid)) { out.duplicate.push(tid); continue; }
      if (count >= MAX_PER_COMPUTER) continue;   // not acknowledged; it comes again once older records expire
      if (rate.length >= MAX_PER_HOUR) continue;   // not acknowledged; the helper sends it again later
      rate.push(this.now());
      store[tid] = { ...record, computer_id: computerId, received_at: new Date(this.now()).toISOString() };
      added.push(tid);
      count += 1;
    }
    if (added.length || pruned) {
      try {
        this.save();
      } catch (e) {
        // Nothing unsaved is acknowledged: roll the batch back so a resend stores it again.
        for (const tid of added) delete store[tid];
        rate.splice(rate.length - added.length, added.length);
        this.rate.set(computerId, rate);
        const lost = new Set(added);
        return { stored: [], duplicate: out.duplicate.filter((t) => !lost.has(t)), refused: out.refused, error: 'save_failed' };
      }
    }
    this.rate.set(computerId, rate);
    out.stored = added;
    return out;
  }

  /** Retention follows when Relay received a record, not the time the helper reported. */
  prune() {
    const cutoff = new Date(this.now() - KEEP_DAYS * 86400_000).toISOString();
    let n = 0;
    for (const recs of Object.values(this.data.records)) for (const [k, r] of Object.entries(recs)) if ((r.received_at || r.finished_at) < cutoff) { delete recs[k]; n += 1; }
    return n;
  }

  /** The newest price entry for this runtime and model in effect on `day`, or null. */
  priceFor(runtime, model, day) {
    let best = null;
    for (const p of this.prices) {
      if (p.runtime !== runtime || p.model !== model || p.effective_from > day) continue;
      if (!best || p.effective_from > best.effective_from) best = p;
    }
    return best;
  }

  /** Cost of one model's tokens: the runtime's own figure when it gave one, else the dated price table, else null. */
  modelCost(r, m) {
    if (m.cost_usd !== null) return { cost_usd: m.cost_usd, cost_basis: 'estimated', cost_source: r.cost_source, price_table: null };
    const p = this.priceFor(r.runtime, m.model, isoDay(r.finished_at));
    if (!p || m.input_tokens === null || m.output_tokens === null) return { cost_usd: null, cost_basis: null, cost_source: null, price_table: null };
    const u = p.usd_per_mtok;
    const c = (m.input_tokens * u.input + m.output_tokens * u.output + (m.cache_read_tokens || 0) * u.cache_read
      + (m.cache_write_tokens || 0) * u.cache_write) / 1e6;
    return { cost_usd: money(c), cost_basis: 'estimated', cost_source: 'price_table', price_table: p.effective_from, price_source: p.source };
  }

  /** UsageRow list (contract section 9), one row per day, computer, agent, runtime, model and source. */
  rows({ from, to, computerId, agentId } = {}) {
    const groups = new Map();
    for (const [cid, recs] of Object.entries(this.data.records)) {
      if (computerId && cid !== computerId) continue;
      for (const r of Object.values(recs)) {
        if (agentId && r.agent_id !== agentId) continue;
        const day = isoDay(r.finished_at);
        if ((from && day < from) || (to && day > to)) continue;
        const models = r.models.length ? r.models : [{ model: null, cost_usd: null, ...Object.fromEntries(TOKEN_FIELDS.map((t) => [t, null])) }];
        // Model rows carry what can be attributed to each model. When the runtime gave a task total, the part no
        // model accounts for goes on the first model's row, so the task counts once and in full.
        const attributed = r.models.reduce((a, m) => a + (m.cost_usd ?? 0), 0);
        const remainder = r.cost_usd !== null ? Math.max(0, money(r.cost_usd - attributed)) : 0;
        models.forEach((m, i) => {
          let cost = this.modelCost(r, m);
          if (r.cost_usd !== null) {
            const own = m.cost_usd ?? 0;
            const add = own + (i === 0 ? remainder : 0);
            cost = add > 0 || m.cost_usd !== null ? { cost_usd: money(add), cost_basis: 'estimated', cost_source: r.cost_source, price_table: null }
              : { cost_usd: null, cost_basis: null, cost_source: null, price_table: null, covered: true };
          }
          const key = [day, cid, r.agent_id, r.runtime, m.model, r.source, cost.cost_source, cost.price_table].join('|');
          let row = groups.get(key);
          if (!row) {
            row = { day, computer_id: cid, agent_id: r.agent_id, runtime: r.runtime, model: m.model, source: r.source,
              tokens_basis: r.models.length ? 'measured' : null, ...Object.fromEntries(TOKEN_FIELDS.map((t) => [t, null])),
              runs: 0, run_seconds: 0, cost_usd: null, cost_basis: cost.cost_basis, cost_source: cost.cost_source,
              price_table: cost.price_table, unpriced_runs: 0 };
            groups.set(key, row);
          }
          for (const t of TOKEN_FIELDS) if (m[t] !== null) row[t] = (row[t] || 0) + m[t];
          // A task with several models counts as one run, on its first model's row.
          if (i === 0) { row.runs += 1; row.run_seconds += r.run_seconds; }
          if (cost.cost_usd !== null) row.cost_usd = money((row.cost_usd || 0) + cost.cost_usd);
          else if (i === 0 && r.runtime !== 'agy' && !cost.covered) row.unpriced_runs += 1;
        });
      }
    }
    const list = [...groups.values()].sort((a, b) => (a.day + a.computer_id + a.agent_id).localeCompare(b.day + b.computer_id + b.agent_id));
    for (const p of this.data.plans) {
      if (computerId && p.computer_ids.length && !p.computer_ids.includes(computerId)) continue;
      list.push({ day: null, month: p.month, computer_id: null, agent_id: null, runtime: 'plan', model: p.name, source: null, tokens_basis: null,
        ...Object.fromEntries(TOKEN_FIELDS.map((t) => [t, null])), runs: null, run_seconds: null,
        cost_usd: p.monthly_usd, cost_basis: 'measured', cost_source: 'entered_by_luke', price_table: null, plan_id: p.plan_id,
        plan_runtime: p.runtime, plan_computer_ids: p.computer_ids, entered_at: p.entered_at });
    }
    return list;
  }

  /** Totals per computer and per agent. Estimated and measured dollars are never added together. */
  summary(opts = {}) {
    const rows = this.rows(opts).filter((r) => r.runtime !== 'plan');
    const roll = (keyOf) => {
      const m = new Map();
      for (const r of rows) {
        const k = keyOf(r);
        const t = m.get(k) || { ...Object.fromEntries(['computer_id', 'agent_id'].map((x) => [x, r[x]])), runs: 0, run_seconds: 0,
          tokens: { input: 0, output: 0, cache_write: 0, cache_read: 0 }, cost_usd_estimated: 0, unpriced_runs: 0, sources: [] };
        t.runs += r.runs; t.run_seconds += r.run_seconds; t.unpriced_runs += r.unpriced_runs;
        t.tokens.input += r.input_tokens || 0; t.tokens.output += r.output_tokens || 0;
        t.tokens.cache_write += r.cache_write_tokens || 0; t.tokens.cache_read += r.cache_read_tokens || 0;
        if (r.cost_basis === 'estimated') t.cost_usd_estimated = money(t.cost_usd_estimated + r.cost_usd);
        const src = r.cost_source ? `${r.source}+${r.cost_source}` : r.source;
        if (!t.sources.includes(src)) t.sources.push(src);
        m.set(k, t);
      }
      return [...m.values()];
    };
    const perAgent = roll((r) => `${r.computer_id}|${r.agent_id}`);
    const perComputer = roll((r) => r.computer_id).map(({ agent_id, ...x }) => x);
    return { per_computer: perComputer, per_agent: perAgent, plans: this.data.plans,
      basis_note: 'Tokens are measured by the runtime. Dollars per task are estimated. Plan prices are measured, entered by Luke.' };
  }

  addPlan(b, newId) {
    const ok = b && isStr(b.name, 60) && typeof b.monthly_usd === 'number' && b.monthly_usd >= 0 && b.monthly_usd < 100000
      && /^\d{4}-\d{2}$/.test(b.month ?? '') && isStr(b.runtime, 20)
      && (b.computer_ids === undefined || (Array.isArray(b.computer_ids) && b.computer_ids.length <= 50 && b.computer_ids.every((x) => /^cmp_[0-9A-Z]{26}$/.test(x))));
    if (!ok) return [400, { error: 'bad_plan' }];
    const plan = { plan_id: newId, name: b.name, runtime: b.runtime, month: b.month, monthly_usd: b.monthly_usd,
      computer_ids: b.computer_ids || [], entered_at: new Date(this.now()).toISOString() };
    this.data.plans = this.data.plans.filter((p) => !(p.name === plan.name && p.month === plan.month));
    this.data.plans.push(plan);
    this.save();
    return [200, plan];
  }
}

/** Hub plugin: `usage.report` frames and the /v0/usage routes. */
export function usagePlugin(store, { newId = () => `pln_${Date.now().toString(36)}` } = {}) {
  return {
    frame(hub, s, c, f) {
      if (f.type !== 'usage.report') return false;
      if (!Array.isArray(f.records) || f.records.length > 100) { hub._error(s, 'bad_frame', f.id); return true; }
      const r = store.add(c.id, c.agents, f.records);
      hub._send(s, 'usage.ack', { task_ids: [...r.stored, ...r.duplicate], refused: r.refused }, f.id);
      if (r.refused.length) hub.onEvent('usage_refused', { computer_id: c.id, refused: r.refused.slice(0, 10) });
      return true;
    },
    async api(req, url, body, send) {
      const p = url.pathname;
      const q = url.searchParams;
      const day = (x) => (x && /^\d{4}-\d{2}-\d{2}$/.test(x) ? x : undefined);
      const opts = { from: day(q.get('from')), to: day(q.get('to')), computerId: q.get('computer_id') || undefined, agentId: q.get('agent_id') || undefined };
      if (req.method === 'GET' && p === '/v0/usage') return send(200, { rows: store.rows(opts) }), true;
      if (req.method === 'GET' && p === '/v0/usage/summary') return send(200, store.summary(opts)), true;
      if (req.method === 'POST' && p === '/v0/usage/plans') return send(...store.addPlan(body, newId())), true;
      return false;
    },
  };
}

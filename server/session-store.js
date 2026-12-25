/**
 * 会话存储层（SessionStore）
 * ================================================================
 * 模型是常驻资产，实例只是它的运行态。本模块负责把"磁盘模型 + 在线实例 + 索引元信息"
 * 拼成一份模型会话列表，并保存那些 .fsm 里不该有的东西：
 *   · 备注 / 置顶 / 最后打开时间
 *   · 每个模型的操作留痕（创建、启动、保存、归档…）
 *   · "改过但没保存"的脏标记
 *
 * 职责边界（很重要）：
 *   · 本模块【不调 WebServer】。实例列表由调用方注入 ——
 *     这样它可以在临时目录里单测，不需要起 FlexSim。
 *   · 磁盘是唯一真相。索引只是补充：删掉索引最坏只丢备注，
 *     模型列表、大小、时间全部能从 readdir + stat 重建。
 *
 * 索引位置：<modelDir>/.platform/index.json（可用 FLEXSIM_STATE_DIR 覆盖）
 * 原子写：先写 .tmp 再 rename，避免半行 JSON 把整份备注废掉。
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { ModelStore } = require('./model-store.js');

const INDEX_VERSION = 1;
/** 每个模型保留多少条留痕。200 条约几十 KB，足够回溯一周的操作 */
const CHAT_MAX = 200;
const CHAT_TEXT_MAX = 2000;
const NOTE_MAX = 500;
/** 索引里有、磁盘上没有的条目，保留 7 天再清 —— 防止网络盘抖动导致备注被误删 */
const MISSING_TTL_MS = 7 * 24 * 3600 * 1000;
const CHAT_ROLES = new Set(['sys', 'model', 'user', 'err']);

/** 状态目录：显式配置优先，其次环境变量，否则落在模型目录旁边的 .platform（不进 availablemodels） */
function resolveStateDir(modelDir, explicit) {
  const v = String(explicit || process.env.FLEXSIM_STATE_DIR || '').trim();
  return v ? path.resolve(v) : path.join(modelDir, '.platform');
}

/** 实例列表 → Map(小写模型名 → 升序实例号数组) */
function groupInstances(instances) {
  const map = new Map();
  (Array.isArray(instances) ? instances : []).forEach(it => {
    const name = String((it && (it.modelname || it.modelName)) || '').trim();
    if (!name) return;
    const n = Number(it && (it.instancenum != null ? it.instancenum : it.instanceNum));
    const k = name.toLowerCase();
    if (!map.has(k)) map.set(k, []);
    const arr = map.get(k);
    if (Number.isFinite(n) && n > 0 && !arr.includes(n)) arr.push(n);
  });
  map.forEach(arr => arr.sort((a, b) => a - b));
  return map;
}

/** 留痕条目收敛成固定形状 */
function normalizeMsg(m) {
  if (!m || typeof m !== 'object') return null;
  // 纯空白（例如只点了"运行"没产生文本）不入库，否则留痕会被空行撑满
  const trimmed = typeof m.text === 'string' ? m.text.trim() : '';
  if (!trimmed) return null;
  const text = trimmed.slice(0, CHAT_TEXT_MAX);
  const role = CHAT_ROLES.has(m.role) ? m.role : 'sys';
  const ts = Number(m.ts);
  return { role, text, ts: Number.isFinite(ts) && ts > 0 ? ts : Date.now() };
}

class SessionStore {
  /**
   * @param {Object} [opts]
   * @param {string} [opts.modelDir]  模型目录（透传给 ModelStore）
   * @param {string} [opts.stateDir]  状态目录，默认 <modelDir>/.platform
   * @param {string} [opts.seedName]  基座名
   * @param {ModelStore} [opts.modelStore] 复用已构造的文件层（单测可注入）
   * @param {Function} [opts.warn]
   */
  constructor(opts) {
    const o = opts || {};
    this.modelStore = o.modelStore || new ModelStore({ modelDir: o.modelDir, seedName: o.seedName });
    this.modelDir = this.modelStore.modelDir;
    this.seedName = this.modelStore.seedName;
    this.stateDir = resolveStateDir(this.modelDir, o.stateDir);
    this.indexPath = path.join(this.stateDir, 'index.json');
    this.archiveDir = path.join(this.stateDir, 'archive');
    this.warn = typeof o.warn === 'function' ? o.warn : (...a) => console.warn('[session-store]', ...a);
    this._chain = Promise.resolve();
  }

  // ───────────────────────── 索引读写 ─────────────────────────

  /**
   * 读索引。文件不存在 = 全新部署，返回空索引；
   * 解析失败 = 索引坏了，备份成 .bak-<ts> 后重建 —— 它是补充不是真相，不该阻断任何功能。
   */
  async _load() {
    let raw = null;
    try {
      raw = await fsp.readFile(this.indexPath, 'utf8');
    } catch (e) {
      if (e && e.code !== 'ENOENT') this.warn('读取索引失败，按空索引继续:', e.message);
      return { version: INDEX_VERSION, models: {} };
    }

    let obj = null;
    try { obj = JSON.parse(raw); } catch (e) { obj = null; }
    if (!obj || typeof obj !== 'object' || !obj.models || typeof obj.models !== 'object') {
      const bak = `${this.indexPath}.bak-${Date.now()}`;
      try {
        await fsp.rename(this.indexPath, bak);
        this.warn('索引损坏，已备份为', path.basename(bak));
      } catch (e) {
        this.warn('索引损坏且备份失败:', e && e.message);
      }
      return { version: INDEX_VERSION, models: {} };
    }
    obj.version = obj.version || INDEX_VERSION;
    return obj;
  }

  /**
   * 写索引：串行 + 原子替换。
   * 串行是因为留痕是"追加"语义 —— 两条并发写各自读到旧值再加，后写的会吃掉先写的。
   */
  _save(idx) {
    this._chain = this._chain.then(async () => {
      await fsp.mkdir(this.stateDir, { recursive: true });
      const tmp = `${this.indexPath}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(idx, null, 2), 'utf8');
      await this._renameRetry(tmp, this.indexPath);
    }).catch(e => this.warn('写索引失败:', e && e.message));
    return this._chain;
  }

  /** Windows 上目标被占用时 rename 会 EPERM，重试几次比直接放弃合理 */
  async _renameRetry(from, to) {
    for (let i = 0; i < 3; i++) {
      try { await fsp.rename(from, to); return; }
      catch (e) { if (i === 2) throw e; await new Promise(r => setTimeout(r, 60)); }
    }
  }

  _entry(idx, name) {
    const k = String(name || '').toLowerCase();
    if (!idx.models[k]) idx.models[k] = {};
    return idx.models[k];
  }

  // ───────────────────────── 查询 ─────────────────────────

  /**
   * 合并磁盘模型 + 在线实例 + 索引元信息。
   * @param {Object} [opts]
   * @param {Array}  [opts.instances]  [{ modelname, instancenum }]，由调用方从 WebServer 取
   * @param {number} [opts.chatLimit]  每个模型返回多少条留痕，默认 200
   */
  async list(opts) {
    const o = opts || {};
    const disk = await this.modelStore.list();
    if (!disk.ok) {
      return { ok: false, error: disk.error, detail: disk.detail, dir: disk.dir, sessions: [] };
    }

    const live = groupInstances(o.instances);
    const idx = await this._load();
    const limit = Math.max(1, Math.min(CHAT_MAX, Number(o.chatLimit) || CHAT_MAX));
    const now = Date.now();
    const sessions = [];
    const seen = new Set();

    for (const m of disk.models) {
      const k = m.name.toLowerCase();
      seen.add(k);
      const e = idx.models[k] || {};
      const insts = live.get(k) || [];
      sessions.push({
        name: m.name,
        file: m.file,
        bytes: m.bytes,
        mtime: m.mtime,
        isSeed: !!m.isSeed,
        online: insts.length > 0,
        instances: insts,
        dirty: !!e.dirty,
        note: typeof e.note === 'string' ? e.note : '',
        pinned: !!e.pinned,
        lastOpened: Number(e.lastOpened) || 0,
        createdAt: Number(e.createdAt) || 0,
        chat: Array.isArray(e.chat) ? e.chat.slice(-limit) : [],
      });
    }

    // 索引里有、磁盘上没有：先记 missingSince，超过 7 天才清。
    let changed = false;
    for (const k of Object.keys(idx.models)) {
      if (seen.has(k)) {
        if (idx.models[k].missingSince) { delete idx.models[k].missingSince; changed = true; }
        continue;
      }
      const e = idx.models[k];
      if (!e.missingSince) { e.missingSince = now; changed = true; }
      else if (now - e.missingSince > MISSING_TTL_MS) { delete idx.models[k]; changed = true; }
    }
    if (changed) await this._save(idx);

    // 置顶 → 在线 → 最近修改
    sessions.sort((a, b) =>
      (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
      (b.online ? 1 : 0) - (a.online ? 1 : 0) ||
      b.mtime - a.mtime);

    return {
      ok: true,
      dir: this.modelDir,
      stateDir: this.stateDir,
      seed: this.seedName,
      count: sessions.length,
      online: sessions.filter(s => s.online).length,
      sessions,
    };
  }

  /** 读单个模型的元信息（模型不存在时明确报 not_found，不静默造条目） */
  async get(name) {
    const nm = this.modelStore.resolveName(name);
    if (!nm.ok) return { ok: false, error: 'bad_name', detail: nm.detail };
    if (!(await this.modelStore.exists(nm.name))) {
      return { ok: false, error: 'not_found', detail: `模型「${nm.name}」不在磁盘上` };
    }
    const idx = await this._load();
    const e = idx.models[nm.name.toLowerCase()] || {};
    return {
      ok: true, model: nm.name,
      meta: {
        note: typeof e.note === 'string' ? e.note : '',
        pinned: !!e.pinned,
        dirty: !!e.dirty,
        lastOpened: Number(e.lastOpened) || 0,
        createdAt: Number(e.createdAt) || 0,
      },
    };
  }

  // ───────────────────────── 元信息 ─────────────────────────

  /**
   * 更新备注/置顶/最后打开时间。只接受的字段有限，避免写坏索引。
   * @param {string} name
   * @param {Object} patch { note?, pinned?, touch? }
   */
  async patchMeta(name, patch) {
    const nm = this.modelStore.resolveName(name);
    if (!nm.ok) return { ok: false, error: 'bad_name', detail: nm.detail };
    if (!(await this.modelStore.exists(nm.name))) {
      return { ok: false, error: 'not_found', detail: `模型「${nm.name}」不在磁盘上（可能已被外部删除或改名）` };
    }

    const idx = await this._load();
    const e = this._entry(idx, nm.name);
    const p = patch || {};
    if (typeof p.note === 'string') e.note = p.note.slice(0, NOTE_MAX);
    if (typeof p.pinned === 'boolean') e.pinned = p.pinned;
    if (p.touch) e.lastOpened = Date.now();
    if (!e.createdAt) e.createdAt = Date.now();
    await this._save(idx);

    return {
      ok: true, model: nm.name,
      meta: { note: e.note || '', pinned: !!e.pinned, dirty: !!e.dirty, lastOpened: e.lastOpened || 0 },
    };
  }

  /** 追加留痕并截断到 CHAT_MAX。空消息直接忽略，不让"点了但没内容"污染历史 */
  async appendChat(name, msgs) {
    const nm = this.modelStore.resolveName(name);
    if (!nm.ok) return { ok: false, error: 'bad_name', detail: nm.detail };
    const clean = (Array.isArray(msgs) ? msgs : []).map(normalizeMsg).filter(Boolean);
    if (!clean.length) return { ok: true, model: nm.name, appended: 0, kept: 0 };

    const idx = await this._load();
    const e = this._entry(idx, nm.name);
    const prev = Array.isArray(e.chat) ? e.chat : [];
    const next = prev.concat(clean).slice(-CHAT_MAX);
    e.chat = next;
    if (!e.createdAt) e.createdAt = Date.now();
    await this._save(idx);
    return { ok: true, model: nm.name, appended: clean.length, kept: next.length };
  }

  // ───────────────────────── 脏标记 ─────────────────────────

  /**
   * 标记/清除"改过但未保存"。
   * 放在索引里而不是内存，是因为重启后内存跟踪会清空 ——
   * 那时报"干净"会让用户以为可以安全关实例，正是最危险的时候。
   */
  async setDirty(name, dirty) {
    const nm = this.modelStore.resolveName(name);
    if (!nm.ok) return { ok: false, error: 'bad_name', detail: nm.detail };
    const idx = await this._load();
    const e = this._entry(idx, nm.name);
    const v = !!dirty;
    if (!!e.dirty === v) return { ok: true, model: nm.name, dirty: v, unchanged: true };
    e.dirty = v;
    if (v) e.dirtyAt = Date.now();
    await this._save(idx);
    return { ok: true, model: nm.name, dirty: v };
  }

  markDirty(name) { return this.setDirty(name, true); }
  clearDirty(name) { return this.setDirty(name, false); }

  // ───────────────────────── 归档 / 删除 ─────────────────────────

  /**
   * 归档：把 .fsm 移到 <stateDir>/archive/，从列表消失但文件还在，可手工恢复。
   * 默认动作必须是它 —— unlink 不可逆，而模型可能是几十 MB 的心血。
   */
  async archive(name) {
    const nm = this.modelStore.resolveName(name);
    if (!nm.ok) return { ok: false, error: 'bad_name', detail: nm.detail };

    const src = this.modelStore.pathOf(nm.name);
    const st = await fsp.stat(src).catch(() => null);
    if (!st || !st.isFile()) {
      return { ok: false, error: 'not_found', detail: `找不到 ${nm.name}.fsm（目录 ${this.modelDir}）` };
    }

    await fsp.mkdir(this.archiveDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const dst = path.join(this.archiveDir, `${nm.name}-${stamp}.fsm`);

    try {
      await fsp.rename(src, dst);
    } catch (e) {
      // 跨盘或文件被短暂占用时退回"复制 + 删除"，失败就如实报，不留半成品
      try {
        await fsp.copyFile(src, dst);
      } catch (e2) {
        return { ok: false, error: 'archive_failed', detail: e2.message };
      }
      const back = await fsp.unlink(src).catch(err => err);
      if (back instanceof Error) {
        await this.modelStore._safeUnlink(dst);
        return { ok: false, error: 'archive_failed', detail: back.message };
      }
    }

    const idx = await this._load();
    const k = nm.name.toLowerCase();
    if (idx.models[k]) {
      idx.models[k].archivedAt = Date.now();
      idx.models[k].dirty = false;
      await this._save(idx);
    }
    return { ok: true, model: nm.name, archive_path: dst, bytes: st.size };
  }

  /**
   * 真删除（不可逆）。调用方必须先确认没有实例在跑 ——
   * FlexSim 已把内容读进内存，删文件后一旦保存会把旧模型"复活"成磁盘上的孤儿。
   */
  async purge(name) {
    const nm = this.modelStore.resolveName(name);
    if (!nm.ok) return { ok: false, error: 'bad_name', detail: nm.detail };

    const file = this.modelStore.pathOf(nm.name);
    const st = await fsp.stat(file).catch(() => null);
    if (!st) return { ok: false, error: 'not_found', detail: `找不到 ${nm.name}.fsm` };

    try {
      await fsp.unlink(file);
    } catch (e) {
      return { ok: false, error: 'purge_failed', detail: e.message };
    }

    const idx = await this._load();
    const k = nm.name.toLowerCase();
    if (idx.models[k]) { delete idx.models[k]; await this._save(idx); }
    return { ok: true, model: nm.name, bytes: st.size };
  }
}

module.exports = {
  SessionStore, resolveStateDir, groupInstances,
  CHAT_MAX, CHAT_TEXT_MAX, NOTE_MAX, MISSING_TTL_MS,
};

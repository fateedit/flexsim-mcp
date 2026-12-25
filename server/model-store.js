/**
 * 模型文件层（ModelStore）
 * ================================================================
 * MCP 此前只知道模型"名字"（走 WebServer 的 availablemodels），
 * 不知道模型目录的绝对路径 —— 而"新建模型""另存为"的本质就是复制 .fsm，
 * 必须有绝对路径。这就是本模块存在的唯一理由。
 *
 * 职责边界（很重要）：
 *   · 本模块【只碰文件系统】，绝不调用 WebServer。
 *     复制完 .fsm 只是磁盘上多了一个文件，要让 FlexSim 认识它还得 createinstance，
 *     那一步由 mcp-server.cjs 编排，不在这一层。
 *   · 名字校验的规则只在这里定义一份。
 *
 * 目录解析优先级（后者覆盖前者）：
 *   默认 D:/Common/flexsim/model  →  环境变量 FLEXSIM_MODEL_DIR
 */
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

/** 冷启动四件套：缺一个，模型就装不了任何新能力 */
const BOOTSTRAP_HANDLERS = ['template', 'copy_handler', 'set_code', 'delete_object'];

/**
 * 标准能力全集 —— 基座要保留的就是这一套。
 *
 * ★ 这一步是实测踩出来的两次教训：
 *   ① 只留四个 bootstrap 时，提炼到最后 save_model 已被删掉，保存直接失败（基座白做）；
 *   ② 补上 save_model（五个）后能保存了，但新建出来的模型调 create_object
 *      返回的是 HTTP 200 + 空 body —— 因为 create_object / set_loc / connect_objects
 *      这些【工具依赖的 handler 本身也被删了】。
 *
 * 所以基座的语义不是"能装能力的最小起点"，而是"干净但功能完整的起点"：
 * 业务对象为 0，业务专用 handler 为 0，标准能力一个不少。
 */
const STANDARD_HANDLERS = [
  'template', 'copy_handler', 'set_code', 'delete_object',
  'create_object', 'rename_node', 'set_loc', 'connect_objects',
  'inspect', 'setprop', 'cmd', 'obj_stats',
  'set_property', 'item_states', 'set_property_code', 'save_model',
];

/** 基座体检与清理白名单：就是标准能力全集 */
const SEED_REQUIRED_HANDLERS = STANDARD_HANDLERS.slice();

const DEFAULT_MODEL_DIR = 'D:/Common/flexsim/model';

/** Windows 文件名非法字符 */
const ILLEGAL_CHARS = /[\\/:*?"<>|]/;
/** Windows 设备保留名（大小写不敏感，带扩展名也算） */
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MODEL_EXT = /\.(fsm|fsx)$/i;

/**
 * 解析模型目录。
 * @param {string} [explicit] 显式传入的目录
 * @returns {string} 绝对路径
 */
function resolveModelDir(explicit) {
  const env = String(process.env.FLEXSIM_MODEL_DIR || '').trim();
  const cfgVal = String(explicit || '').trim();
  return path.resolve(env || cfgVal || DEFAULT_MODEL_DIR);
}

class ModelStore {
  /**
   * @param {Object} [opts]
   * @param {string} [opts.modelDir]  模型目录
   * @param {string} [opts.seedName]  基座模型名，默认 seed
   */
  constructor(opts) {
    const o = opts || {};
    this.modelDir = resolveModelDir(o.modelDir);
    this.seedName = String(o.seedName || 'seed').trim() || 'seed';
  }

  /** 模型名 → 绝对文件路径（不带扩展名时补 .fsm） */
  pathOf(name) {
    const base = String(name || '').replace(MODEL_EXT, '');
    return path.join(this.modelDir, base + '.fsm');
  }

  /**
   * 校验并规整模型名。
   * 允许中文、空格（中间）、点（非结尾）；自动去掉用户可能输入的 .fsm 后缀。
   * @returns {{ok:boolean, name?:string, reason?:string, detail?:string}}
   */
  resolveName(raw) {
    const s = String(raw == null ? '' : raw);
    if (!s.trim()) return { ok: false, reason: 'empty', detail: '模型名不能为空' };
    if (s !== s.trim()) return { ok: false, reason: 'whitespace', detail: '模型名首尾不能有空格' };
    if (ILLEGAL_CHARS.test(s)) {
      return { ok: false, reason: 'illegal_char', detail: '不能包含 \\ / : * ? " < > | 这些字符' };
    }
    if (/\.$/.test(s)) return { ok: false, reason: 'trailing_dot', detail: '模型名不能以点结尾' };
    if (s.length > 100) return { ok: false, reason: 'too_long', detail: '模型名不能超过 100 个字符' };

    const stem = s.replace(MODEL_EXT, '').trim();
    if (!stem) return { ok: false, reason: 'empty', detail: '模型名不能为空' };
    if (RESERVED_NAMES.test(stem)) {
      return { ok: false, reason: 'reserved', detail: `「${stem}」是 Windows 保留名，换一个` };
    }
    return { ok: true, name: stem };
  }

  /**
   * 列出模型目录下的模型文件。
   * 排除 _autosave，附带体积与修改时间。
   */
  async list() {
    let files = [];
    try {
      files = await fsp.readdir(this.modelDir);
    } catch (e) {
      return { ok: false, error: 'read_dir_failed', detail: e.message, dir: this.modelDir, models: [] };
    }

    const models = [];
    for (const f of files) {
      if (!MODEL_EXT.test(f)) continue;
      if (/_autosave\.(fsm|fsx)$/i.test(f)) continue;
      const full = path.join(this.modelDir, f);
      let st = null;
      try { st = await fsp.stat(full); } catch (e) { continue; }
      if (!st.isFile()) continue;
      const name = f.replace(MODEL_EXT, '');
      models.push({
        name, file: f, bytes: st.size, mtime: st.mtimeMs,
        isSeed: name.toLowerCase() === this.seedName.toLowerCase(),
      });
    }
    models.sort((a, b) => b.mtime - a.mtime);
    return { ok: true, dir: this.modelDir, models };
  }

  /** 某个模型是否存在 */
  async exists(name) {
    const st = await fsp.stat(this.pathOf(name)).catch(() => null);
    return !!st && st.isFile();
  }

  /**
   * 复制模型文件。默认不覆盖；失败一定清理半成品。
   * @param {string} from 源模型名
   * @param {string} to   目标模型名
   * @param {Object} [opts] { overwrite:boolean }
   */
  async clone(from, to, opts) {
    const o = opts || {};
    const srcName = this.resolveName(from);
    if (!srcName.ok) return { ok: false, error: 'bad_source', detail: srcName.detail };
    const dstName = this.resolveName(to);
    if (!dstName.ok) return { ok: false, error: 'bad_name', detail: dstName.detail, name: dstName };
    if (srcName.name.toLowerCase() === dstName.name.toLowerCase()) {
      return { ok: false, error: 'same_name', detail: '源模型与目标模型不能同名' };
    }

    const src = this.pathOf(srcName.name);
    const dst = this.pathOf(dstName.name);

    const srcStat = await fsp.stat(src).catch(() => null);
    if (!srcStat || !srcStat.isFile()) {
      return { ok: false, error: 'source_missing', detail: `找不到源模型 ${srcName.name}.fsm（目录 ${this.modelDir}）` };
    }
    if (srcStat.size <= 0) {
      return { ok: false, error: 'source_empty', detail: `源模型 ${srcName.name}.fsm 是空文件，不能作为复制源` };
    }

    const existed = await fsp.stat(dst).catch(() => null);
    if (existed && !o.overwrite) {
      return { ok: false, error: 'name_taken', detail: `「${dstName.name}」已经存在，换一个名字` };
    }

    const t0 = Date.now();
    try {
      await fsp.copyFile(src, dst);
    } catch (e) {
      await this._safeUnlink(dst);
      return { ok: false, error: 'copy_failed', detail: e.message };
    }

    // 复制后必须核对字节数：磁盘满、权限、杀软拦截都可能让 copyFile "成功"但文件被截断，
    // 而一个被截断的 .fsm 会被 availablemodels 正常列出来，用户点开就报损坏，极难排查。
    const dstStat = await fsp.stat(dst).catch(() => null);
    if (!dstStat || dstStat.size !== srcStat.size) {
      await this._safeUnlink(dst);
      return {
        ok: false, error: 'copy_failed',
        detail: `复制后大小不一致（源 ${srcStat.size} / 目标 ${dstStat ? dstStat.size : 0}），已清理半成品`,
      };
    }

    return {
      ok: true, from: srcName.name, to: dstName.name, path: dst,
      bytes: dstStat.size, took_ms: Date.now() - t0, overwritten: !!existed,
    };
  }

  /** 删除半成品。清理失败要能被看见，不能静默吞掉 */
  async _safeUnlink(p) {
    try {
      await fsp.unlink(p);
      return true;
    } catch (e) {
      if (e && e.code === 'ENOENT') return true;
      console.warn('[model-store] 清理半成品失败:', p, e && e.message);
      return false;
    }
  }

  /**
   * 基座就绪体检。
   * @param {string[]} [liveHandlers] 该模型当前真实存在的 handler 名（从模型树读出来）
   * @returns {{ready:boolean, exists:boolean, bytes:number, missing:string[], ...}}
   */
  async seedStatus(liveHandlers) {
    const file = this.pathOf(this.seedName);
    const st = await fsp.stat(file).catch(() => null);
    const live = Array.isArray(liveHandlers) ? liveHandlers : null;
    const missing = live ? SEED_REQUIRED_HANDLERS.filter(h => !live.includes(h)) : [];

    return {
      // 没查 handler 时只按"文件在且有内容"判定，避免把"尚未验证"说成"不可用"
      ready: !!st && st.size > 0 && (!live || missing.length === 0),
      seed: this.seedName,
      file,
      exists: !!st,
      bytes: st ? st.size : 0,
      mtime: st ? st.mtimeMs : 0,
      required: SEED_REQUIRED_HANDLERS.slice(),
      missing,
      handlers_checked: !!live,
      dir: this.modelDir,
    };
  }
}

module.exports = {
  ModelStore, resolveModelDir,
  BOOTSTRAP_HANDLERS, STANDARD_HANDLERS, SEED_REQUIRED_HANDLERS, DEFAULT_MODEL_DIR,
};

#!/usr/bin/env node
/**
 * FlexSim WebServer MCP Server（stdio）
 * ---------------------------------------------------------------
 * 把 registry.json 里定义的工具（WebServer handler 调用）包装成 MCP 协议，
 * 供 Claude Desktop / Cursor 等 MCP 客户端直接连接操作 FlexSim 模型。
 * 启动（仓库根目录）：node server/mcp-server.cjs
 *
 * 注意：MCP stdio 协议下 stdout 只能输出 JSON-RPC 响应，日志一律走 stderr。
 */
const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const readline = require('readline')
const { spawn } = require('child_process')
const { ModelStore, SEED_REQUIRED_HANDLERS } = require('./model-store.js')
const { SessionStore } = require('./session-store.js')

const REGISTRY_PATH = process.env.FSW_REGISTRY || path.join(__dirname, 'registry.json')
const BASE = process.env.FLEXSIM_WS_BASE || 'http://localhost/webserver.dll'
const TIMEOUT = 30000

const registry = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'))

// 版本号以 package.json 为准（作为 npm 包安装后同样可读），避免与发布版本脱节
const PKG_VERSION = (() => {
  try {
    return require('../package.json').version
  } catch {
    return '0.0.0'
  }
})()
let selectedTarget = process.env.FLEXSIM_MODEL
  ? {
      modelName: process.env.FLEXSIM_MODEL,
      instanceNum: Number(process.env.FLEXSIM_INSTANCE) || 1
    }
  : null

// WebServer 服务目录与 node 可执行文件：一律由环境变量提供，源码里不写死任何具体路径
const WS_DIR = process.env.FLEXSIM_WS_DIR || ''
const NODE_EXE = process.env.FLEXSIM_NODE || process.execPath
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 模型文件层 / 会话存储（惰性构造；只在用到新建/保存/会话类工具时才解析目录）
let _store = null
let _sessions = null
function getStore() {
  if (!_store) _store = new ModelStore({ seedName: process.env.FLEXSIM_SEED || 'seed' })
  return _store
}
function getSessions() {
  if (!_sessions) _sessions = new SessionStore({ modelStore: getStore() })
  return _sessions
}
const jsonOut = (obj) => JSON.stringify(obj, null, 2)

/** 检测 WebServer 是否在线 */
async function checkWebserver() {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(), 4000)
  try {
    const res = await fetch(append(BASE, { instancelist: '' }), { signal: c.signal })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(t)
  }
}

/** 直接启动 WebServer（当前用户权限；端口绑定可能失败） */
function startWebserverDirect() {
  try {
    const proc = spawn(NODE_EXE, ['index.js'], {
      cwd: WS_DIR,
      detached: true,
      stdio: 'ignore'
    })
    proc.on('error', () => {})
    proc.unref()
    return true
  } catch {
    return false
  }
}

/** 提权（UAC）启动 WebServer */
function startWebserverElevated() {
  return new Promise((resolve) => {
    const ps =
      `Start-Process cmd.exe -Verb RunAs -ArgumentList '/c','cd /d "${WS_DIR}" && start "FlexSim WebServer" /MIN node index.js'`
    const proc = spawn('powershell.exe', ['-NoProfile', '-Command', ps], {
      windowsHide: true,
      stdio: 'ignore'
    })
    proc.on('error', () => resolve(false))
    proc.on('exit', () => resolve(true))
  })
}

// ── URL 工具 ──────────────────────────────────────────────
const enc = (s) => encodeURIComponent(String(s))
const encPath = (p) => encodeURIComponent(p).replace(/%2F/g, '/')

function append(url, params = {}, flags = [], raw = {}) {
  let out = url
  const sep = () => (out.includes('?') ? '&' : '?')
  for (const f of flags) out += sep() + f
  for (const [k, v] of Object.entries(raw)) out += sep() + k + '=' + v
  for (const [k, v] of Object.entries(params)) out += sep() + k + '=' + enc(v)
  return out
}

async function get(url, timeout = TIMEOUT) {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(), timeout)
  try {
    const res = await fetch(url, { signal: c.signal })
    const text = await res.text()
    // ⚠️ WebServer 怪行为：404/500 有时以「HTTP 200 + 正文 'HTTP/1.1 404 ...'」返回——
    // 归一化为 ok:false + 对应状态码，让各工具能正确识别错误
    const m = text.match(/^HTTP\/1\.1 (\d{3})/)
    if (m && res.ok) return { ok: false, status: Number(m[1]), text }
    return { ok: res.ok, status: res.status, text }
  } catch (e) {
    return { ok: false, status: 0, text: String((e && e.message) || e) }
  } finally {
    clearTimeout(t)
  }
}

function xmlTag(xml, tag) {
  const m = xml.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'))
  return m ? m[1].trim() : ''
}

function xmlAll(xml, tag) {
  const out = []
  const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g')
  let m
  while ((m = re.exec(xml))) out.push(m[1].trim())
  return out
}

/** 把 XML 里的业务标签抽成对象（status/reason/before/after/...），内容允许含字面量尖括号 */
function extractTags(text) {
  const out = {}
  const re = /<([a-zA-Z_][\w]*?)>([\s\S]*?)<\/\1>/g
  let m
  while ((m = re.exec(String(text || '')))) out[m[1]] = m[2]
  return out
}

async function onlineInstances() {
  const r = await get(append(BASE, { instancelist: '' }), 8000)
  const models = xmlAll(r.text, 'modelname')
  const nums = xmlAll(r.text, 'instancenum')
  return models.map((modelName, i) => ({
    modelName,
    instanceNum: Number(nums[i]) || 1
  }))
}

/** 实例列表（模型层字段名 modelname/instancenum，供 session-store 合并） */
async function listInstancesRaw() {
  const r = await get(append(BASE, { instancelist: '' }), 8000)
  if (!r.ok) return { ok: false, instances: [], status: r.status }
  const models = xmlAll(r.text, 'modelname')
  const nums = xmlAll(r.text, 'instancenum')
  return {
    ok: true,
    instances: models.map((m, i) => ({ modelname: m, instancenum: Number(nums[i]) || 1 }))
  }
}

async function validateTarget(target) {
  const online = await onlineInstances()
  const found = online.some(
    (item) => item.modelName === target.modelName && item.instanceNum === target.instanceNum
  )
  if (!found) {
    throw new Error(
      `目标实例 ${target.modelName}#${target.instanceNum} 不在线；请先 open_model，再 select_target`
    )
  }
  return target
}

// ── 目标实例解析：显式参数 > 已选择目标 > 唯一在线实例 ──────────
async function resolveTarget(args) {
  const explicitModel = typeof args.model === 'string' && args.model ? args.model : ''
  if (explicitModel) {
    return validateTarget({
      modelName: explicitModel,
      instanceNum: Number(args.instance) || 1
    })
  }
  if (selectedTarget) return validateTarget(selectedTarget)

  const online = await onlineInstances()
  if (online.length === 1) return online[0]
  if (online.length === 0) throw new Error('没有在线模型实例；请先 open_model')
  throw new Error(
    '检测到多个在线实例，已拒绝使用“第一个实例”；请先调用 select_target 明确选择模型'
  )
}
const cmdRoot = (t) => append(BASE, { queryinstance: t.modelName, instancenum: t.instanceNum })

// ── 工具执行器 ────────────────────────────────────────────
function summarizeXml(xml) {
  const status = xmlTag(xml, 'status') || 'ok'
  const reason = xmlTag(xml, 'reason')
  return `<status:${status}>${reason ? ' reason=' + reason : ''}`
}

async function listHandlers(cfg) {
  const r = await get(append(cmdRoot(cfg), { treelayer: '' }, [], { path: 'Tools/serverinterface/queryhandlers' }))
  if (!r.ok) return []
  try {
    const node = JSON.parse(r.text)
    return (node.subnodes || []).map((n) => n.name).filter(Boolean)
  } catch {
    return []
  }
}

async function ensureHandler(cfg, id) {
  const hs = await listHandlers(cfg)
  if (hs.includes(id)) return true
  const item = (registry.catalog || []).find((c) => c.id === id)
  if (!item) return false
  const url = append(cmdRoot(cfg), { copy_handler: '', value: 'template', name: id, code: item.code })
  const r = await get(url)
  return xmlTag(r.text, 'status') === 'success'
}

async function writeNode(cfg, path, value) {
  const tpl = await get(append(cmdRoot(cfg), {}, [], { template: '', value: encPath(path), action: encPath(value) }))
  if (tpl.ok) return summarizeXml(tpl.text)
  const res = await get(append(cmdRoot(cfg), {}, [], { setnodedata: encPath(path), value: encPath(value) }))
  return summarizeXml(res.text)
}

/**
 * 与平台控制面同款的请求分类：把「200+404 错误页」「空 body」都判为失败。
 * 新工具（verify / save / extract_seed / 实例管理）用它，旧工具继续走 get() 保持行为不变。
 */
async function requestRaw(url, timeout = TIMEOUT) {
  const c = new AbortController()
  const t = setTimeout(() => c.abort(), timeout)
  try {
    const res = await fetch(url, { signal: c.signal })
    const text = await res.text()
    if (/^\s*HTTP\/1\.[01]\s+\d{3}/i.test(text)) {
      return { ok: false, status: res.status, text, error: 'http_error_body', detail: text.slice(0, 300) }
    }
    if (!res.ok) {
      return { ok: false, status: res.status, text, error: 'http_' + res.status, detail: text.slice(0, 300) }
    }
    if (!text || !text.trim()) {
      return { ok: false, status: 200, text: '', error: 'empty_body', detail: 'HTTP 200 + 空 body —— 编译失败 / handler 不存在 / 实例不可用' }
    }
    return { ok: true, status: res.status, text }
  } catch (e) {
    return { ok: false, status: 0, text: '', error: e && e.name === 'AbortError' ? 'timeout' : 'network', detail: String((e && e.message) || e) }
  } finally {
    clearTimeout(t)
  }
}

async function createInstanceRaw(model) {
  const r = await requestRaw(append(BASE, { createinstance: model }), 180000)
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail }
  const status = xmlTag(r.text, 'status')
  const instancenum = Number(xmlTag(r.text, 'instancenum') || 0)
  return {
    ok: status === 'success' && instancenum > 0,
    status, instancenum,
    reason: xmlTag(r.text, 'reason') || null,
  }
}

async function terminateInstanceRaw(model, instancenum) {
  const r = await requestRaw(append(BASE, { terminateinstance: model, instancenum }))
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail }
  return { ok: xmlTag(r.text, 'status') === 'success', status: xmlTag(r.text, 'status'), reason: xmlTag(r.text, 'reason') || null }
}

async function treeLayerRaw(cfg, treePath) {
  const r = await requestRaw(append(cmdRoot(cfg), { treelayer: '' }, [], { path: treePath || 'MODEL:' }))
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail, subnodes: [] }
  let json = null
  try { json = JSON.parse(r.text) } catch (e) {}
  const subnodes = json && json.subnodes ? json.subnodes.map((x) => ({ name: x.name, data: x.data, type: x.type })) : []
  return { ok: true, subnodes }
}

async function deleteObjectRaw(cfg, name) {
  const r = await requestRaw(append(cmdRoot(cfg), { delete_object: '', value: String(name || '') }))
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail }
  return { ok: xmlTag(r.text, 'status') === 'success', status: xmlTag(r.text, 'status'), reason: xmlTag(r.text, 'reason') || null }
}

async function callHandlerRaw(cfg, handler, args, timeout = TIMEOUT) {
  const params = {}
  for (const k of ['value', 'action', 'name', 'msg', 'code', 'cmdid', 'key', 'to']) {
    if (args && args[k] !== undefined && args[k] !== null) params[k] = String(args[k])
  }
  const r = await requestRaw(append(cmdRoot(cfg), params, [], { [handler]: '' }), timeout)
  if (!r.ok) return { ok: false, error: r.error, detail: r.detail, handler }
  return {
    ok: true, handler, text: r.text,
    status: xmlTag(r.text, 'status') || '',
    reason: xmlTag(r.text, 'reason') || null,
  }
}

async function waitForHandlerSystem(cfg, timeoutMs) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    const r = await treeLayerRaw(cfg, 'Tools/serverinterface/queryhandlers')
    last = r
    if (r.ok) {
      const hs = r.subnodes.map((x) => x.name).filter(Boolean)
      if (hs.length) return { ok: true, handlers: hs, waited_ms: Date.now() - t0 }
    }
    await sleep(1500)
  }
  return { ok: false, handlers: [], waited_ms: Date.now() - t0, detail: (last && (last.detail || last.error)) || '等待 handler 体系超时' }
}

/** 核对 save_model 是否真的落盘：轮询文件大小/修改时间（保存是异步的） */
async function waitForSaveLanded(file, before) {
  const statOf = () => fsp.stat(file).catch(() => null)
  const t0 = Date.now()
  for (let i = 0; i < 20; i++) {
    await sleep(800)
    const after = await statOf()
    if (!after) continue
    if (!before || after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
      return { landed: true, after, saved_ms: Date.now() - t0 }
    }
  }
  return { landed: false, after: null, saved_ms: Date.now() - t0 }
}

/**
 * 从任意带 handler 体系的模型提炼能力基座：
 * 复制 → 开实例 → 等 handler 就绪 → 清业务对象 → 只留标准能力 → 复核 → 保存并核对落盘。
 * 任何一步失败都删掉半成品并关实例 —— 一个装不了能力的 seed.fsm 比没有更糟。
 */
async function extractSeed(args) {
  const store = getStore()
  const src = store.resolveName(args.from)
  if (!src.ok) return { ok: false, error: 'bad_source', reason: src.reason, detail: src.detail }
  const dst = store.resolveName(args.to || store.seedName)
  if (!dst.ok) return { ok: false, error: 'bad_name', reason: dst.reason, detail: dst.detail }
  if (src.name.toLowerCase() === dst.name.toLowerCase()) {
    return { ok: false, error: 'same_name', detail: '来源与基座不能同名 —— 提炼会清空业务对象，不该就地破坏源模型' }
  }

  // 白名单含 save_model：它不参与自举，但基座缺了它就永远存不回去
  const keep = new Set([].concat(SEED_REQUIRED_HANDLERS, (args.keep || []).map(String)))
  const SYSTEM_OBJECTS = new Set(['Tools', 'FlexsimModelFloor', 'DefaultNavigator', 'DefaultNetworkNavigator'])
  const statOf = (p) => fsp.stat(p).catch(() => null)

  const cp = await store.clone(src.name, dst.name, { overwrite: !!args.overwrite })
  if (!cp.ok) return Object.assign({ ok: false }, cp)

  let spawnedInst = 0
  const abort = async (error, detail, extra) => {
    if (spawnedInst) {
      try { await terminateInstanceRaw(cp.to, spawnedInst) } catch (e) { /* 收尾失败不掩盖主错误 */ }
    }
    await store._safeUnlink(cp.path)
    return Object.assign({ ok: false, error, detail, aborted: true }, extra || {})
  }

  const inst = await createInstanceRaw(cp.to)
  if (!inst.ok) return await abort('instance_failed', inst.reason || inst.error || 'createinstance 失败')
  const n = inst.instancenum || 1
  spawnedInst = n
  const cfg = { modelName: cp.to, instanceNum: n }

  const ready = await waitForHandlerSystem(cfg, Number(args.timeout_ms) || 90000)
  if (!ready.ok) {
    return await abort('handler_system_missing',
      `${cp.to} 实例已启动但读不到 handler 体系：${ready.detail}。来源模型本身可能就没有能力基座`,
      { instancenum: n, waited_ms: ready.waited_ms })
  }

  const modelTree = await treeLayerRaw(cfg, 'MODEL:')
  const objects = ((modelTree && modelTree.subnodes) || [])
    .map((x) => x.name).filter((nm) => nm && !SYSTEM_OBJECTS.has(nm))

  const removedObjects = []
  for (const nm of objects) {
    const r = await deleteObjectRaw(cfg, nm)
    removedObjects.push(r && r.ok ? nm : '!' + nm)
  }

  const hTree = await treeLayerRaw(cfg, 'Tools/serverinterface/queryhandlers')
  const extraNames = ((hTree && hTree.subnodes) || [])
    .map((x) => x.name).filter((nm) => nm && !keep.has(nm))

  // delete_object 只从模型根解析，handler 必须给完整路径
  const removedHandlers = []
  const HQ = 'Tools/serverinterface/queryhandlers/'
  for (const nm of extraNames) {
    const r = await deleteObjectRaw(cfg, HQ + nm)
    removedHandlers.push(r && r.ok ? nm : '!' + nm)
  }

  // 删除是异步的（3~8 秒才在树上生效），复核前必须等
  await sleep(6000)

  const t2 = await treeLayerRaw(cfg, 'MODEL:')
  const remainObjects = ((t2 && t2.subnodes) || [])
    .map((x) => x.name).filter((nm) => nm && !SYSTEM_OBJECTS.has(nm))

  const remainHandlers = await listHandlers(cfg)
  const missingRequired = SEED_REQUIRED_HANDLERS.filter((h) => !remainHandlers.includes(h))
  const stillExtra = remainHandlers.filter((h) => !keep.has(h))

  if (remainObjects.length || missingRequired.length || stillExtra.length) {
    return await abort('cleanup_incomplete',
      `清理未达标：残留对象 [${remainObjects.join(',') || '无'}]；` +
      `缺失必需 handler [${missingRequired.join(',') || '无'}]；` +
      `多余 handler [${stillExtra.join(',') || '无'}]。已删掉半成品，未保存`,
      { remain_objects: remainObjects, remain_handlers: remainHandlers, missing_required: missingRequired })
  }

  const before = await statOf(cp.path)
  const save = await callHandlerRaw(cfg, 'save_model', { value: cp.to }, 30000)
  const { landed, after } = await waitForSaveLanded(cp.path, before)
  if (!save || save.ok === false || !landed) {
    await store._safeUnlink(cp.path)
    return {
      ok: false, error: 'save_failed', aborted: true,
      detail: '清理已通过，但保存校验失败（.fsm 的时间与大小没变化），已删掉半成品',
      removed_objects: removedObjects, removed_handlers: removedHandlers,
    }
  }

  return {
    ok: true, seed: cp.to, from: cp.from, instancenum: n,
    removed_objects: removedObjects, removed_handlers: removedHandlers,
    kept_handlers: remainHandlers,
    bytes: after ? after.size : cp.bytes,
    waited_ms: ready.waited_ms,
    note: `${cp.to}.fsm 已生成并保存；create_model 现在可以从它派生新模型`,
  }
}

async function executeTool(name, args) {
  // 平台级工具不依赖目标实例（WebServer 挂掉时也能执行，用于自愈）
  const BASE_TOOLS = new Set([
    'get_guide', 'webserver_status', 'start_webserver',
    'list_instances', 'list_models', 'open_model', 'get_target', 'select_target',
    // 模型文件层 / 会话（不依赖目标实例，只碰磁盘或显式参数）
    'seed_status', 'create_model', 'clone_model', 'list_sessions', 'model_meta',
    'model_log', 'reveal_model', 'delete_model', 'extract_seed', 'terminate_instance',
    'save_model'
  ])
  const cfg = BASE_TOOLS.has(name) ? null : await resolveTarget(args)
  let out = ''
  switch (name) {
    case 'get_guide':
      out = registry.guide || '<empty>无指南</empty>'
      break
    case 'webserver_status': {
      out = (await checkWebserver())
        ? '<ok>WebServer 在线（响应正常）</ok>'
        : '<error>WebServer 未运行（无响应）——请先调用 start_webserver 启动</error>'
      break
    }
    case 'start_webserver': {
      if (await checkWebserver()) {
        out = '<ok>WebServer 已在线，无需启动</ok>'
        break
      }
      // 不预设安装位置：没配就没有可靠的目标目录，直接给出可执行的提示
      if (!WS_DIR) {
        out =
          '<error>未配置 WebServer 服务目录：请设置环境变量 FLEXSIM_WS_DIR 指向含 index.js 的 WebServer 目录' +
          '（FLEXSIM_NODE 可选，默认使用当前 node 进程），或手动用管理员权限运行 WebServer 的启动脚本</error>'
        break
      }
      startWebserverDirect()
      await sleep(4000)
      if (await checkWebserver()) {
        out = '<ok>已启动 WebServer（node index.js）</ok>'
        break
      }
      // 端口绑定通常需要管理员权限 → 提权（可能弹 UAC）
      await startWebserverElevated()
      await sleep(5000)
      out = (await checkWebserver())
        ? '<ok>已通过管理员权限启动 WebServer</ok>'
        : '<error>启动失败：WebServer 仍无响应。请检查 WebServer 安装目录（' + WS_DIR + '）或手动运行启动脚本（需管理员）</error>'
      break
    }
    case 'list_instances': {
      const r = await get(append(BASE, { instancelist: '' }), 8000)
      const models = xmlAll(r.text, 'modelname')
      const nums = xmlAll(r.text, 'instancenum')
      out = models.length ? models.map((m, i) => `${m}#${nums[i] || '?'}`).join(', ') : '<empty>无运行实例</empty>'
      break
    }
    case 'get_target': {
      out = selectedTarget
        ? `<target>${selectedTarget.modelName}#${selectedTarget.instanceNum}</target>`
        : '<empty>尚未选择目标；多个实例在线时必须先调用 select_target</empty>'
      break
    }
    case 'select_target': {
      const target = {
        modelName: String(args.model || ''),
        instanceNum: Number(args.instance) || 1
      }
      if (!target.modelName) throw new Error('model 不能为空')
      await validateTarget(target)
      selectedTarget = target
      out = `<target>${target.modelName}#${target.instanceNum}</target>`
      break
    }
    case 'list_models': {
      const r = await get(append(BASE, { availablemodels: '' }), 8000)
      const models = xmlAll(r.text, 'modelname')
      out = models.length ? models.join(', ') : '<empty>'
      break
    }
    case 'open_model': {
      const model = String(args.model || '')
      emitProgress(0, 1, '正在启动模型实例：' + model)
      const r = await get(append(BASE, { createinstance: model }), 180000)
      emitProgress(1, 1, '模型实例启动请求已完成')
      out = summarizeXml(r.text)
      break
    }
    case 'seed_status': {
      out = jsonOut(Object.assign({ ok: true }, await getStore().seedStatus()))
      break
    }
    case 'create_model': {
      const store = getStore()
      const nm = store.resolveName(args.name)
      if (!nm.ok) { out = jsonOut({ ok: false, error: 'bad_name', reason: nm.reason, detail: nm.detail }); break }
      const base = String(args.base || store.seedName || 'seed').trim()
      // 基座体检放在复制之前：基座不存在时直接给出"怎么造基座"
      const seed = await store.seedStatus()
      if (!seed.exists) {
        out = jsonOut({
          ok: false, error: 'seed_missing', seed,
          detail: `基座 ${seed.seed}.fsm 不存在（目录 ${seed.dir}）。用 extract_seed 从任意带 handler 的模型产出，或把一个自带四个 bootstrap handler 的模型另存为 ${seed.seed}.fsm`,
        })
        break
      }
      const cp = await store.clone(base, nm.name)
      if (!cp.ok) { out = jsonOut(Object.assign({ ok: false }, cp)); break }
      const inst = await createInstanceRaw(cp.to)
      out = jsonOut({
        ok: !!inst.ok, model: cp.to, base: cp.from,
        instancenum: inst.instancenum || null,
        bytes: cp.bytes, copy_ms: cp.took_ms,
        error: inst.ok ? null : 'instance_failed',
        detail: inst.ok ? null : (inst.reason || inst.error || 'createinstance 失败'),
        note: inst.ok ? '模型已复制并受理启动；加载需要时间，稍后用 list_instances 确认就绪' : null,
      })
      break
    }
    case 'clone_model': {
      const store = getStore()
      const dst = store.resolveName(args.to)
      if (!dst.ok) { out = jsonOut({ ok: false, error: 'bad_name', reason: dst.reason, detail: dst.detail }); break }
      // 覆盖一个正在运行的模型很危险：磁盘换了内存还是旧的，一保存会把旧模型写回去
      if (args.overwrite) {
        const online = await onlineInstances()
        const running = online.some((x) => String(x.modelName).toLowerCase() === dst.name.toLowerCase())
        if (running) {
          out = jsonOut({ ok: false, error: 'target_running', detail: `「${dst.name}」还有实例在运行 —— 覆盖会让磁盘与内存不一致，先终止实例再覆盖` })
          break
        }
      }
      const cp = await store.clone(args.from, dst.name, { overwrite: !!args.overwrite })
      if (!cp.ok) { out = jsonOut(Object.assign({ ok: false }, cp)); break }
      if (args.open === false) {
        out = jsonOut({ ok: true, model: cp.to, from: cp.from, bytes: cp.bytes, copy_ms: cp.took_ms, instancenum: null, note: '已复制，未启动实例（open=false）' })
        break
      }
      const inst = await createInstanceRaw(cp.to)
      out = jsonOut({
        ok: !!inst.ok, model: cp.to, from: cp.from,
        instancenum: inst.instancenum || null,
        bytes: cp.bytes, copy_ms: cp.took_ms,
        error: inst.ok ? null : 'instance_failed',
        detail: inst.ok ? null : (inst.reason || inst.error || 'createinstance 失败'),
        note: inst.ok ? '副本已生成并受理启动；副本内容为源模型最后一次保存时的磁盘状态' : null,
      })
      break
    }
    case 'list_sessions': {
      const li = await listInstancesRaw()
      const r = await getSessions().list({ instances: li.ok ? li.instances : [], chatLimit: args.chat_limit })
      out = jsonOut(Object.assign({}, r, {
        ws_online: li.ok,
        ws_error: li.ok ? null : `HTTP ${li.status}`,
      }))
      break
    }
    case 'model_meta': {
      const sessions = getSessions()
      const patch = {}
      if (typeof args.note === 'string') patch.note = args.note
      if (typeof args.pinned === 'boolean') patch.pinned = args.pinned
      if (args.touch) patch.touch = true
      if (typeof args.dirty === 'boolean') {
        const d = await sessions.setDirty(args.model, args.dirty)
        if (!d.ok) { out = jsonOut(d); break }
      }
      out = jsonOut(Object.keys(patch).length ? await sessions.patchMeta(args.model, patch) : await sessions.get(args.model))
      break
    }
    case 'model_log': {
      out = jsonOut(await getSessions().appendChat(args.model, args.msgs))
      break
    }
    case 'reveal_model': {
      const store = getStore()
      const nm = store.resolveName(args.model)
      if (!nm.ok) { out = jsonOut({ ok: false, error: 'bad_name', reason: nm.reason, detail: nm.detail }); break }
      const file = store.pathOf(nm.name)
      const st = await fsp.stat(file).catch(() => null)
      if (!st) { out = jsonOut({ ok: false, error: 'not_found', detail: `找不到 ${nm.name}.fsm（目录 ${store.modelDir}）` }); break }
      const { execFile } = require('child_process')
      if (process.platform === 'win32') execFile('explorer.exe', ['/select,' + file], () => {})
      else if (process.platform === 'darwin') execFile('open', ['-R', file], () => {})
      else execFile('xdg-open', [path.dirname(file)], () => {})
      out = jsonOut({ ok: true, model: nm.name, file })
      break
    }
    case 'save_model': {
      let model = String(args.model || '').trim()
      let n = Number(args.instance) || 0
      if (!model) {
        const t = await resolveTarget(args)
        model = t.modelName
        if (!n) n = t.instanceNum
      }
      if (!n) n = 1
      const store = getStore()
      const file = store.pathOf(model)
      const statOf = () => fsp.stat(file).catch(() => null)

      // 先看有没有在线实例：没有实例时 WebServer 只会回 404，直说"没在线实例"更有用
      const li = await listInstancesRaw()
      const live = li.instances
        .filter((x) => String(x.modelname).toLowerCase() === model.toLowerCase())
        .map((x) => Number(x.instancenum))
      if (!live.length) {
        out = jsonOut({
          ok: false, error: 'not_running', model, instancenum: n,
          detail: `「${model}」没有在线实例，没有可保存的内容 —— 先启动实例再保存`,
          hint: '保存是把内存里的模型写回 .fsm；实例关掉后内存里的改动已经没了',
        })
        break
      }
      if (!live.includes(n)) {
        out = jsonOut({ ok: false, error: 'bad_instance', model, instancenum: n, instances: live, detail: `实例 #${n} 不在线（当前在线：#${live.join(', #')}）` })
        break
      }

      const before = await statOf()
      const r = await callHandlerRaw({ modelName: model, instanceNum: n }, 'save_model', { value: model }, 30000)
      if (!r.ok) {
        out = jsonOut({
          ok: false, error: r.error || 'save_failed', model, instancenum: n,
          detail: r.detail || '调用 save_model 失败',
          hint: '实例不在线，或这个模型没装 save_model handler（基座缺能力时就是这样）',
        })
        break
      }
      const { landed, after, saved_ms } = await waitForSaveLanded(file, before)
      if (!landed) {
        out = jsonOut({
          ok: false, error: 'save_not_landed', model, instancenum: n,
          detail: `${file} 的大小与修改时间在 ${Math.round(saved_ms / 1000)} 秒内没有变化 —— 命令发出了但内容可能仍在内存里`,
          bytes: before ? before.size : 0,
        })
        break
      }
      out = jsonOut({
        ok: true, model, instancenum: n,
        bytes: after.size, bytes_before: before ? before.size : 0,
        mtime: after.mtimeMs, saved_ms, status: r.status || 'success', file,
        note: '已写回磁盘并核对过文件变化',
      })
      break
    }
    case 'delete_model': {
      const store = getStore()
      const sessions = getSessions()
      const nm = store.resolveName(args.model)
      if (!nm.ok) { out = jsonOut({ ok: false, error: 'bad_name', reason: nm.reason, detail: nm.detail }); break }
      const li = await listInstancesRaw()
      const running = li.instances
        .filter((x) => String(x.modelname).toLowerCase() === nm.name.toLowerCase())
        .map((x) => Number(x.instancenum))
      if (running.length) {
        out = jsonOut({ ok: false, error: 'target_running', detail: `「${nm.name}」还有实例在跑（#${running.join(', #')}）—— 先关闭实例再归档或删除`, instances: running })
        break
      }
      if (args.purge) {
        const r = await sessions.purge(nm.name)
        out = jsonOut(Object.assign({ mode: 'purge' }, r, r.ok ? { note: `${nm.name}.fsm 已永久删除` } : {}))
      } else {
        const r = await sessions.archive(nm.name)
        out = jsonOut(Object.assign({ mode: 'archive' }, r, r.ok ? { note: `已归档到 ${r.archive_path}，需要时可以手工移回模型目录` } : {}))
      }
      break
    }
    case 'extract_seed': {
      out = jsonOut(await extractSeed(args))
      break
    }
    case 'terminate_instance': {
      const model = String(args.model || '').trim()
      if (!model) { out = jsonOut({ ok: false, error: 'bad_args', detail: '必须指定 model' }); break }
      const n = Number(args.instance) || 1
      out = jsonOut(Object.assign({ model, instancenum: n }, await terminateInstanceRaw(model, n)))
      break
    }
    case 'list_handlers': {
      const r = await get(append(cmdRoot(cfg), { treelayer: '' }, [], { path: 'Tools/serverinterface/queryhandlers' }))
      if (!r.ok) {
        out = `<error>实例不可用或不存在（HTTP ${r.status}）——先用 list_instances 确认目标模型在线</error>`
        break
      }
      try {
        const node = JSON.parse(r.text)
        const hs = (node.subnodes || []).map((n) => n.name).filter(Boolean)
        out = hs.length ? hs.join(', ') : '<empty>未部署任何 handler（可用 deploy_handler 部署）</empty>'
      } catch {
        out = '<error>解析 handler 列表失败</error>'
      }
      break
    }
    case 'get_node': {
      const r = await get(append(cmdRoot(cfg), {}, [], { getnodedata: encPath(String(args.path || '')) }))
      if (!r.ok) {
        out =
          r.status === 404
            ? '<error>节点不存在或实例不可用（HTTP 404）——用 list_tree 确认路径大小写，或用 list_instances 确认实例在线</error>'
            : `<error>HTTP ${r.status}</error>`
        break
      }
      out = r.text
      break
    }
    case 'write_node':
      out = await writeNode(cfg, String(args.path || ''), String(args.value ?? ''))
      break
    case 'create_object': {
      const r = await get(append(cmdRoot(cfg), { create_object: '', value: String(args.type || ''), name: String(args.name || '') }))
      out = summarizeXml(r.text)
      break
    }
    case 'set_loc': {
      // 不依赖模型侧 set_loc handler：用 template 写坐标节点。
      // ★ 必须按名字写 spatial/spatialx|y|z：部分库对象（尺寸型 FixedResource）的
      //   spatial/1..3 是【尺寸】（宽/深/高）而非坐标，位置在 spatial/5..7；
      //   直接写 spatial/1..3 会改尺寸，导致对象异常、上游积压。
      const obj = String(args.object || '')
      const x = Number(args.x ?? 0)
      const y = Number(args.y ?? 0)
      const z = Number(args.z ?? 0)
      const parts = []
      for (const [node, v] of [['spatial/spatialx', x], ['spatial/spatialy', y], ['spatial/spatialz', z]]) {
        const r = await writeNode(cfg, `${obj}>${node}`, String(v))
        parts.push(`${node}=${v}`)
      }
      out = `已设置 ${obj} 位置：` + parts.join('，')
      break
    }
    case 'connect_objects': {
      const key = args.key === 'S' ? 'S' : 'A'
      const r = await requestRaw(append(cmdRoot(cfg), { connect_objects: '', value: String(args.from || ''), to: String(args.to || ''), key }))
      if (!r.ok) {
        out = jsonOut({ ok: false, error: r.error, detail: r.detail, handler: 'connect_objects' })
        break
      }
      const tags = extractTags(r.text)
      const status = tags.status || ''
      const before = Number(tags.before)
      const after = Number(tags.after)
      out = jsonOut({
        ok: status === 'success',
        status,
        from: tags.from || String(args.from || ''),
        to: tags.to || String(args.to || ''),
        key,
        applied: Number.isFinite(before) && Number.isFinite(after) ? after > before : null,
        connections: { before: Number.isFinite(before) ? before : null, after: Number.isFinite(after) ? after : null },
        reason: tags.reason || null,
        tags,
      })
      break
    }
    case 'delete_object': {
      const r = await get(append(cmdRoot(cfg), { delete_object: '', value: String(args.object || '') }))
      out = summarizeXml(r.text)
      break
    }
    case 'list_tree': {
      const raw = typeof args.path === 'string' ? (args.path.trim() || 'MODEL:') : 'MODEL:'
      const r = await get(append(cmdRoot(cfg), { treelayer: '' }, [], { path: raw === 'MODEL:' ? 'MODEL:' : encPath(raw) }))
      if (!r.ok) { out = `<error>HTTP ${r.status}</error>`; break }
      try {
        const node = JSON.parse(r.text)
        const kids = (node.subnodes || []).map((n) => `${n.name}${n.hasSubnodes ? '/' : ''}`)
        out = kids.length ? kids.join(', ') : '<empty>'
      } catch (e) { out = '<error>解析失败</error>' }
      break
    }
    case 'add_node': {
      const r = await get(append(cmdRoot(cfg), { add_node: '', value: String(args.parent || ''), name: String(args.name || '') }))
      out = summarizeXml(r.text)
      break
    }
    case 'rename_node': {
      if (!(await ensureHandler(cfg, 'rename_node'))) { out = '<error>无法部署 rename_node</error>'; break }
      const r = await get(append(cmdRoot(cfg), { name: String(args.name || '') }, [], { rename_node: '', value: encPath(String(args.path || '')) }))
      out = summarizeXml(r.text)
      break
    }
    case 'control': {
      const action = String(args.action || '')
      const r = await get(append(cmdRoot(cfg), {}, [action]))
      out = r.ok ? `<ok>${action} 已发送</ok>` : `<error>HTTP ${r.status}</error>`
      break
    }
    case 'set_datetime': {
      const r = await get(append(cmdRoot(cfg), { set_datetime: '', value: String(args.datetime || '') }))
      out = r.ok ? '<ok>已设置模型时间（需 reset 生效）</ok>' : `<error>HTTP ${r.status}</error>`
      break
    }
    case 'set_stop_time': {
      const r = await get(append(cmdRoot(cfg), { setstoptime: Number(args.seconds || 0) }))
      out = r.ok ? '<ok>已设置停止时间</ok>' : `<error>HTTP ${r.status}</error>`
      break
    }
    case 'set_run_speed': {
      const r = await get(append(cmdRoot(cfg), { setrunspeed: Number(args.speed || 1) }))
      out = r.ok ? '<ok>已设置运行速度</ok>' : `<error>HTTP ${r.status}</error>`
      break
    }
    case 'get_run_state': {
      const s = await get(append(cmdRoot(cfg), { getrunstate: '' }))
      const t = await get(append(cmdRoot(cfg), { getruntime: '' }))
      out = `runstate=${xmlTag(s.text, 'runstate')} runtime=${t.text.replace(/<\?xml[^>]*\?>|<\/?[a-z]+>/gi, '').trim()}`
      break
    }
    case 'deploy_handler': {
      const tpl = typeof args.template === 'string' && args.template ? args.template : 'template'
      const r = await get(append(cmdRoot(cfg), { copy_handler: '', value: tpl, name: String(args.name || ''), code: String(args.code || '') }))
      out = summarizeXml(r.text)
      break
    }
    case 'verify_handler': {
      const name = String(args.name || '')
      const tree = await treeLayerRaw(cfg, 'Tools/serverinterface/queryhandlers')
      if (!tree.ok) {
        out = jsonOut({ ok: false, verdict: 'instance_unavailable', handler: name, detail: tree.detail || tree.error })
        break
      }
      const hs = tree.subnodes.map((x) => x.name).filter(Boolean)
      if (!hs.includes(name)) {
        out = jsonOut({ ok: false, verdict: 'missing', handler: name, detail: 'list_handlers 里没有这个节点 —— 根本没部署上', handlers: hs })
        break
      }
      // 能列到，再真调一次确认能编译执行
      const probe = args.value != null ? { value: args.value } : {}
      const call = await callHandlerRaw(cfg, name, probe)
      if (call.ok) {
        out = jsonOut({ ok: true, verdict: 'ok', handler: name, detail: '编译通过，可正常调用', response: call.text, status: call.status })
        break
      }
      // 编译失败有两种静默形态：空 body，和 200 包着的 404 错误页
      if (call.error === 'empty_body' || call.error === 'http_error_body') {
        out = jsonOut({
          ok: false, verdict: 'compile_failed', handler: name,
          detail: call.error === 'empty_body'
            ? 'HTTP 200 + 空 body —— 编译失败（静默，不报错）'
            : 'HTTP 200 + 正文是 404 错误页 —— 编译失败（静默，不报错）',
          hint: '检查 FlexScript 是否违反硬规则（参数无关 / applicationcommand / GET/ 前缀）',
        })
        break
      }
      out = jsonOut({ ok: false, verdict: 'call_failed', handler: name, error: call.error, detail: call.detail })
      break
    }
    case 'set_handler_code': {
      const name = String(args.name || '')
      const r = await callHandlerRaw(cfg, 'set_code', { value: name, action: String(args.code || '') })
      if (!r.ok) {
        out = jsonOut({ ok: false, error: r.error, detail: r.detail, handler: name })
        break
      }
      const ok = r.status === 'success'
      out = jsonOut({
        ok, status: r.status, reason: r.reason, handler: name,
        note: '源码已写入并重编译；需再次验证',
        next: ok ? `必须再调 verify_handler(name="${name}")` : null,
      })
      break
    }
    case 'call_handler': {
      const handler = String(args.handler || '')
      const params = {}
      if (args.value !== undefined) params.value = String(args.value)
      if (args.action !== undefined) params.action = String(args.action)
      if (args.name !== undefined) params.name = String(args.name)
      if (args.msg !== undefined) params.msg = String(args.msg)
      const r = await requestRaw(append(cmdRoot(cfg), params, [], { [handler]: '' }))
      if (!r.ok) {
        out =
          r.error === 'empty_body' || r.error === 'http_error_body'
            ? '<error>handler 编译失败或未部署（HTTP 200 空 body）—— 先 list_handlers / verify_handler</error>'
            : r.status === 404
              ? '<error>handler 未部署或实例不可用（HTTP 404）——先 list_handlers 确认，或用 deploy_handler 部署</error>'
              : `<error>HTTP ${r.status}</error>`
        break
      }
      out = r.text
      break
    }
    default:
      // 未知工具：抛错 → tools/call 返回 isError:true（MCP 规范：工具失败走 result.isError）
      throw new Error('未知工具 ' + name)
  }
  if (out.length > 60000) out = out.slice(0, 60000) + '…(截断)'
  return out
}

// ── MCP stdio 协议 ────────────────────────────────────────
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

/**
 * 串行队列：tools/call 按到达顺序逐个执行（避免并发竞态与响应乱序）。
 * 代价：长工具（open_model 等）会阻塞后续调用——对本机单客户端场景可接受。
 */
let taskQueue = Promise.resolve()
function enqueue(task) {
  taskQueue = taskQueue.then(task, task)
  return taskQueue
}

/** tools/list_changed 通知：工具集变化时调用，通知客户端重新 tools/list。 */
let toolsChangedNotifier = null
function emitToolsChanged() {
  if (toolsChangedNotifier) toolsChangedNotifier()
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
}
/** 供宿主（main.cjs / 未来动态工具集）注册钩子 */
function setToolsChangedNotifier(fn) {
  toolsChangedNotifier = fn
}

// ── logging 能力：客户端可设级别，服务端按级别发 notifications/message ──
let logLevel = 'info'
function emitLog(level, data) {
  const order = { debug: 0, info: 1, warning: 2, error: 3 }
  if ((order[level] ?? 1) < (order[logLevel] ?? 1)) return
  send({ jsonrpc: '2.0', method: 'notifications/message', params: { level, data: String(data) } })
}

// ── progress 能力：长工具（open_model）经 notifications/progress 上报进度 ──
let currentProgressToken = null
function emitProgress(progress, total, message) {
  if (currentProgressToken == null) return
  const params = { progress, total, message: String(message) }
  if (currentProgressToken !== '') params.progressToken = currentProgressToken
  send({ jsonrpc: '2.0', method: 'notifications/progress', params })
}

// ── prompts 能力：prompts/list + prompts/get（模板来自 registry.prompts）──
function buildPromptMessages(promptDef, args) {
  const sys = '你是 FlexSim 远程建模助手。规则见 get_guide（先调用它）。'
  const a = args || {}
  const texts = {
    model_overview:
      '请先 webserver_status 确认 WebServer 在线，再 list_instances / list_handlers / list_tree 了解当前模型，给出简洁概览。',
    build_production_line:
      '请按以下描述搭建产线：' + (a.description || '（未提供描述）') +
      '\n步骤：create_object 逐个建对象 → set_loc 排布坐标 → connect_objects 用 A 连接连线 → control(reset) 后 control(run) → get_node 读 variable_nrreleased 验证实体流动。完成后给出总结与 Ctrl+S 提示。',
    add_feature:
      '请为当前模型添加新功能。需求：' + (a.requirement || '（未提供需求）') +
      '\n步骤：用 deploy_handler 生成参数无关代码（只读 GET/value、GET/action、GET/name、GET/msg，签名 replyNode=param(1)/parsedRequestNode=param(2)），部署后立即 call_handler 验证，最后给 Ctrl+S 提示。'
  }
  return [
    { role: 'system', content: sys },
    { role: 'user', content: texts[promptDef.name] || '请执行该提示对应的操作。' }
  ]
}

function run() {
  process.stderr.write('[flexsim-webserver-mcp] started, base=' + BASE + '\n')
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      // 解析失败：JSON-RPC 规范 -32700（无 id 时发通知级别错误亦可，此处直接忽略）
      return
    }
    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: 'flexsim-webserver-mcp', version: PKG_VERSION },
          // MCP 协议标准：服务端操作指南，随握手交给客户端（Claude 等会展示给模型）
          instructions: registry.guide || ''
        }
      })
      emitLog('info', 'server started, base=' + BASE)
    } else if (msg.method === 'notifications/initialized' || (msg.method || '').startsWith('notifications/')) {
      /* 通知无需响应 */
    } else if (msg.method === 'notifications/logging/setLevel') {
      const level = msg.params && msg.params.level
      if (level) logLevel = level
    } else if (msg.method === 'ping') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
    } else if (msg.method === 'tools/list') {
      const tools = (registry.tools || []).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.parameters || { type: 'object', properties: {} }
      }))
      send({ jsonrpc: '2.0', id: msg.id, result: { tools } })
    } else if (msg.method === 'prompts/list') {
      const prompts = (registry.prompts || []).map((p) => ({
        name: p.name,
        description: p.description,
        arguments: (p.arguments || []).map((a) => ({
          name: a.name,
          description: a.description,
          required: !!a.required
        }))
      }))
      send({ jsonrpc: '2.0', id: msg.id, result: { prompts } })
    } else if (msg.method === 'prompts/get') {
      const params = msg.params || {}
      const name = typeof params.name === 'string' ? params.name : ''
      const promptDef = (registry.prompts || []).find((p) => p.name === name)
      if (!promptDef) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown prompt: ' + name } })
        return
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          description: promptDef.description,
          messages: buildPromptMessages(promptDef, params.arguments || {})
        }
      })
    } else if (msg.method === 'tools/call') {
      const params = msg.params || {}
      const name = typeof params.name === 'string' ? params.name : ''
      if (!name) {
        // JSON-RPC 规范：参数无效
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'missing tool name' } })
        return
      }
      const args = params.arguments || {}
      const meta = params._meta || {}
      currentProgressToken = meta.progressToken != null ? meta.progressToken : null
      // 串行执行，保证响应顺序 = 请求顺序
      enqueue(() =>
        executeTool(name, args)
          .then((text) => {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text }], isError: false }
            })
          })
          .catch((e) => {
            emitLog('error', 'tool ' + name + ' failed: ' + String((e && e.message) || e))
            // 工具执行内部错误：isError:true（MCP 规范：工具失败走 result 而非 error）
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: '<error>' + String((e && e.message) || e) + '</error>' }],
                isError: true
              }
            })
          })
          .finally(() => {
            currentProgressToken = null
          })
      )
    } else if (msg.id !== undefined) {
      // JSON-RPC 规范：方法不存在
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found: ' + msg.method } })
    }
  })
}

module.exports = { run, executeTool, emitToolsChanged, setToolsChangedNotifier }

// 直接以 node electron/mcp-server.cjs 运行时立即启动 MCP server
if (require.main === module) {
  run()
}

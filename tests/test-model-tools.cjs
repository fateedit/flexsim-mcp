#!/usr/bin/env node
/**
 * Offline tests for the model-file / session tools added to the FlexSim MCP server
 * (seed_status, create_model, clone_model, list_sessions, model_meta, model_log,
 *  save_model, delete_model, terminate_instance, verify_handler, set_handler_code).
 *
 * Spawns server/mcp-server.cjs with FLEXSIM_MODEL_DIR pointed at a temp dir and
 * FLEXSIM_WS_BASE pointed at a closed port — no FlexSim required.
 *
 * Usage:
 *   node tests/test-model-tools.cjs
 */
'use strict'

const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const SERVER = path.join(__dirname, '..', 'server', 'mcp-server.cjs')
const TIMEOUT_MS = 15000

let passed = 0
let failed = 0
const failures = []

function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`  PASS  ${name}`)
  } else {
    failed++
    failures.push(name + (detail ? ` — ${detail}` : ''))
    console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`)
  }
}

function rpc(child, pending, method, params, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`timeout waiting for response id=${id} (${method})`))
    }, TIMEOUT_MS)
    pending.set(id, { resolve: (msg) => { clearTimeout(timer); resolve(msg) } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}

function notify(child, method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
}

function makeTempModelDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flexsim-mcp-test-'))
  fs.writeFileSync(path.join(dir, 'seed.fsm'), 'SEED-CONTENT-' + 'x'.repeat(64))
  fs.writeFileSync(path.join(dir, 'demo.fsm'), 'DEMO-CONTENT-' + 'y'.repeat(64))
  return dir
}

function main() {
  const tmpDir = makeTempModelDir()
  const child = spawn(process.execPath, [SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, {
      FLEXSIM_MODEL_DIR: tmpDir,
      FLEXSIM_STATE_DIR: path.join(tmpDir, '.platform'),
      FLEXSIM_WS_BASE: 'http://127.0.0.1:1/webserver.dll',
      FLEXSIM_WS_DIR: '',
    }),
  })

  const pending = new Map()
  let stdoutBuf = ''
  let stderrText = ''

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8')
    let nl
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl).trim()
      stdoutBuf = stdoutBuf.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch (e) { continue }
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        p.resolve(msg)
      }
    }
  })
  child.stderr.on('data', (chunk) => { stderrText += chunk.toString('utf8') })

  let nextId = 1
  const id = () => nextId++
  const call = async (name, args) => {
    const r = await rpc(child, pending, 'tools/call', { name, arguments: args || {} }, id())
    const res = r.result || {}
    const text = (res.content && res.content[0] && res.content[0].text) || ''
    let parsed = null
    try { parsed = JSON.parse(text) } catch (e) {}
    return { res, text, parsed }
  }

  const run = async () => {
    console.log('FlexSim MCP — model tools offline test')
    console.log(`model dir: ${tmpDir}\n`)

    await rpc(child, pending, 'initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'model-tools-test', version: '1.0.0' },
    }, id())
    notify(child, 'notifications/initialized', {})

    // ── 1. new tools registered ──
    console.log('[1] tools/list includes new tools')
    const tl = await rpc(child, pending, 'tools/list', {}, id())
    const names = ((tl.result && tl.result.tools) || []).map((t) => t.name)
    const added = [
      'seed_status', 'create_model', 'clone_model', 'list_sessions', 'model_meta',
      'model_log', 'reveal_model', 'save_model', 'delete_model', 'extract_seed',
      'terminate_instance', 'verify_handler', 'set_handler_code',
    ]
    check('all 13 new tools present', added.every((n) => names.includes(n)),
      added.filter((n) => !names.includes(n)).join(',') || 'all present')
    check('total tool count is 38', names.length === 38, String(names.length))

    // ── 2. seed_status ──
    console.log('\n[2] seed_status')
    const ss = await call('seed_status')
    check('seed_status ok', ss.parsed && ss.parsed.ok === true, ss.text.slice(0, 200))
    check('seed exists', ss.parsed && ss.parsed.exists === true)
    check('seed ready', ss.parsed && ss.parsed.ready === true)
    check('seed required list non-empty', ss.parsed && Array.isArray(ss.parsed.required) && ss.parsed.required.length > 0)

    // ── 3. clone_model (open=false, no FlexSim needed) ──
    console.log('\n[3] clone_model')
    const cm = await call('clone_model', { from: 'demo', to: 'demo-copy', open: false })
    check('clone ok', cm.parsed && cm.parsed.ok === true, cm.text.slice(0, 200))
    check('clone file created', fs.existsSync(path.join(tmpDir, 'demo-copy.fsm')))
    check('clone refuses existing name',
      (await call('clone_model', { from: 'demo', to: 'demo-copy', open: false })).parsed.ok === false)
    check('clone refuses same name',
      (await call('clone_model', { from: 'demo', to: 'demo', open: false })).parsed.error === 'same_name')
    check('clone rejects illegal name',
      (await call('clone_model', { from: 'demo', to: 'bad/name', open: false })).parsed.error === 'bad_name')

    // ── 4. create_model (WebServer offline → clone lands, instance fails) ──
    console.log('\n[4] create_model')
    const cr = await call('create_model', { name: 'new-one' })
    check('create_model reports instance_failed', cr.parsed && cr.parsed.error === 'instance_failed', cr.text.slice(0, 200))
    check('create_model copied the .fsm', fs.existsSync(path.join(tmpDir, 'new-one.fsm')))
    const cr2 = await call('create_model', { name: 'no-such-base', base: 'nope' })
    check('create_model reports source_missing', cr2.parsed && cr2.parsed.error === 'source_missing', cr2.text.slice(0, 200))

    // ── 5. list_sessions (offline: still lists disk models) ──
    console.log('\n[5] list_sessions')
    const ls = await call('list_sessions')
    check('list_sessions ok', ls.parsed && ls.parsed.ok === true, ls.text.slice(0, 200))
    check('list_sessions ws_online=false', ls.parsed && ls.parsed.ws_online === false)
    const snames = ((ls.parsed && ls.parsed.sessions) || []).map((s) => s.name)
    check('list_sessions includes disk models', ['seed', 'demo', 'demo-copy', 'new-one'].every((n) => snames.includes(n)), snames.join(','))
    check('seed flagged isSeed', ((ls.parsed && ls.parsed.sessions) || []).some((s) => s.name === 'seed' && s.isSeed))

    // ── 6. model_meta / model_log ──
    console.log('\n[6] model_meta / model_log')
    const mm = await call('model_meta', { model: 'demo', note: '测试备注', pinned: true })
    check('model_meta ok', mm.parsed && mm.parsed.ok === true, mm.text.slice(0, 200))
    check('model_meta saved note', mm.parsed && mm.parsed.meta && mm.parsed.meta.note === '测试备注')
    check('model_meta saved pinned', mm.parsed && mm.parsed.meta && mm.parsed.meta.pinned === true)
    const mg = await call('model_meta', { model: 'demo' })
    check('model_meta read back', mg.parsed && mg.parsed.meta && mg.parsed.meta.note === '测试备注')
    const ml = await call('model_log', { model: 'demo', msgs: [{ role: 'sys', text: '创建模型' }, { role: 'user', text: '  ' }] })
    check('model_log appends non-empty only', ml.parsed && ml.parsed.ok === true && ml.parsed.appended === 1, ml.text.slice(0, 200))
    const ls2 = await call('list_sessions')
    const demoSession = ((ls2.parsed && ls2.parsed.sessions) || []).find((s) => s.name === 'demo')
    check('session carries chat + note', !!(demoSession && demoSession.chat.length === 1 && demoSession.note === '测试备注'))
    check('pinned model sorted first', ls2.parsed.sessions[0].name === 'demo', ls2.parsed.sessions[0].name)

    // ── 7. save_model (no online instance → not_running) ──
    console.log('\n[7] save_model')
    const sm = await call('save_model', { model: 'demo', instance: 1 })
    check('save_model reports not_running offline', sm.parsed && sm.parsed.error === 'not_running', sm.text.slice(0, 200))

    // ── 8. delete_model (archive then purge) ──
    console.log('\n[8] delete_model')
    const dm = await call('delete_model', { model: 'demo-copy' })
    check('delete_model archives by default', dm.parsed && dm.parsed.ok === true && dm.parsed.mode === 'archive', dm.text.slice(0, 200))
    check('archived file removed from model dir', !fs.existsSync(path.join(tmpDir, 'demo-copy.fsm')))
    check('archived file kept in archive dir', !!(dm.parsed && dm.parsed.archive_path && fs.existsSync(dm.parsed.archive_path)))
    const dp = await call('delete_model', { model: 'new-one', purge: true })
    check('delete_model purge removes file', dp.parsed && dp.parsed.ok === true && !fs.existsSync(path.join(tmpDir, 'new-one.fsm')))

    // ── 9. terminate_instance (offline → network error surfaced) ──
    console.log('\n[9] terminate_instance')
    const ti = await call('terminate_instance', { model: 'demo', instance: 1 })
    check('terminate_instance reports failure offline', ti.parsed && ti.parsed.ok === false && ti.parsed.error === 'network', ti.text.slice(0, 200))

    // ── 10. target-scoped new tools fail cleanly offline ──
    console.log('\n[10] verify_handler / set_handler_code offline')
    const vh = await call('verify_handler', { name: 'template' })
    check('verify_handler returns isError when no instance', vh.res.isError === true, vh.text.slice(0, 120))
    const sh = await call('set_handler_code', { name: 'template', code: 'return param(1);' })
    check('set_handler_code returns isError when no instance', sh.res.isError === true, sh.text.slice(0, 120))

    console.log('\n[11] stderr discipline')
    check('server logged to stderr', stderrText.length > 0)
  }

  const cleanup = () => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (e) {}
  }

  const finish = () => {
    child.kill()
    cleanup()
    console.log(`\n${'='.repeat(52)}`)
    console.log(`  ${passed} passed, ${failed} failed`)
    if (failed) {
      console.log('\nFailures:')
      for (const f of failures) console.log('  - ' + f)
    }
    console.log('='.repeat(52))
    process.exit(failed ? 1 : 0)
  }

  run()
    .then(finish)
    .catch((err) => {
      console.log(`\nFATAL: ${err.message}`)
      if (stderrText) console.log('server stderr:\n' + stderrText.slice(0, 2000))
      cleanup()
      process.exit(1)
    })
}

main()

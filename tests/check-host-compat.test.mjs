// 兼容性扫描脚本的纯逻辑单测（tests/check-host-compat.test.mjs）。
//
// 只测不起真宿主的部分：版本判定规则（对齐 dsh-app-boot 的
// evaluatePluginCompatibility）、exports 子路径/导出符号的静态解析、
// profile/compatibility.json 读取、静态风险扫描与 CLI 冒烟。
//
// 运行：node tests/check-host-compat.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  loadSemver, dshEngineRange, evaluatePluginCompat, loadExemptions, isExempted,
  resolvePluginDir, loadProfilePlugins, resolveHostPackagesDir, exportKeysOf,
  isSubpathExported, readExportedSymbols, loadHostPackageIndex, scanPluginRisks, scanCompat,
} from '../scripts/check-host-compat.mjs'

const tests = []
function test(name, fn) { tests.push({ name, fn }) }

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')

// semver 优先从本机 profile（宿主依赖树）加载；机器上没有 DSH/semver 时，
// 依赖 semver 的用例标 SKIP（与仓库「缺宿主不判失败」的口径一致）。
const semver = loadSemver(null)
const sat = (v, r) => {
  if (semver === null) return false
  try { return semver.satisfies(v, r, { includePrerelease: true }) === true } catch { return false }
}
const NEEDS_SEMVER = new Set([
  'evaluatePluginCompat：engines.dsh 满足 → ok（basis=engines.dsh）',
  'evaluatePluginCompat：engines.dsh 优先，忽略满足的 peer（不满足即 reject）',
  'evaluatePluginCompat：engines.dsh 为 { dsh: range } 对象形态也认',
  'evaluatePluginCompat：无 engines 时看 peer 里 @deepseek-ai/dsh 与 dsh-*，其余 peer 忽略',
  'evaluatePluginCompat：无 engines 无 dsh peer → ok（basis=none，宿主不拦）',
  'evaluatePluginCompat：includePrerelease 语义（预发布目标版本）',
  'scanCompat：兼容 / 不兼容 / 豁免 / 读不到 四类判定与汇总',
  'CLI 冒烟：--help 退出码 0；缺目标版本退出码 2；--json 输出可解析',
])

/** 临时目录工具：用完自动清理。 */
function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rf3-compat-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}

// ── 1. 版本判定规则 ────────────────────────────────────────────────────

test('evaluatePluginCompat：engines.dsh 满足 → ok（basis=engines.dsh）', () => {
  const r = evaluatePluginCompat({ engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' } }, '0.2.2-rc.5', sat)
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'engines.dsh')
  assert.deepEqual(r.unmet, {})
})

test('evaluatePluginCompat：engines.dsh 优先，忽略满足的 peer（不满足即 reject）', () => {
  const meta = {
    engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' },
    peerDependencies: { '@deepseek-ai/dsh-session': '*' },
  }
  const r = evaluatePluginCompat(meta, '0.3.0-rc.2', sat)
  assert.equal(r.ok, false, 'engines.dsh 不满足时不能因为 peer 宽松就放行')
  assert.equal(r.basis, 'engines.dsh')
  assert.equal(r.unmet['engines.dsh'], '>=0.2.2-rc.1 <0.3.0-0')
})

test('evaluatePluginCompat：engines.dsh 为 { dsh: range } 对象形态也认', () => {
  assert.equal(dshEngineRange({ engines: { dsh: { dsh: '^0.3.0-rc.1' } } }), '^0.3.0-rc.1')
  const r = evaluatePluginCompat({ engines: { dsh: { dsh: '^0.3.0-rc.1' } } }, '0.3.0-rc.2', sat)
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'engines.dsh')
})

test('evaluatePluginCompat：无 engines 时看 peer 里 @deepseek-ai/dsh 与 dsh-*，其余 peer 忽略', () => {
  const meta = {
    peerDependencies: {
      '@deepseek-ai/dsh-session': '^0.2.2-rc.1',
      '@deepseek-ai/dsh-settings': '>=0.1.0 <0.3',
      react: '^18.0.0',
      'some-other': '^1.0.0',
    },
  }
  const r = evaluatePluginCompat(meta, '0.3.0-rc.2', sat)
  assert.equal(r.ok, false)
  assert.equal(r.basis, 'peerDependencies')
  assert.deepEqual(Object.keys(r.unmet).sort(), ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-settings'])
  const r2 = evaluatePluginCompat(meta, '0.2.2-rc.5', sat)
  assert.equal(r2.ok, true)
  assert.deepEqual(r2.unmet, {})
})

test('evaluatePluginCompat：无 engines 无 dsh peer → ok（basis=none，宿主不拦）', () => {
  const r = evaluatePluginCompat({ peerDependencies: { react: '^18.0.0' } }, '0.3.0', sat)
  assert.equal(r.ok, true)
  assert.equal(r.basis, 'none')
})

test('evaluatePluginCompat：includePrerelease 语义（预发布目标版本）', () => {
  // ^0.3.0-rc.1 允许 0.3.0-rc.2；>=0.2.2-rc.1 <0.3.0-0 不允许 0.3.0-rc.2
  assert.equal(evaluatePluginCompat({ engines: { dsh: '^0.3.0-rc.1' } }, '0.3.0-rc.2', sat).ok, true)
  assert.equal(evaluatePluginCompat({ engines: { dsh: '>=0.2.2-rc.1 <0.3.0-0' } }, '0.3.0-rc.2', sat).ok, false)
  // 坏 range → 视为不满足（不抛）
  assert.equal(evaluatePluginCompat({ engines: { dsh: 'not-a-range' } }, '0.3.0', sat).ok, false)
})

// ── 2. 豁免表 ──────────────────────────────────────────────────────────

test('compatibility.json：读豁免表并按 name@version 命中目标版本', () => {
  withTmp(dir => {
    writeJson(join(dir, 'compatibility.json'), { 'dsh-openwrite@0.2.40': ['0.2.2-rc.5'], 'x@1.0.0': ['0.3.0'] })
    const ex = loadExemptions(dir)
    assert.equal(isExempted(ex, 'dsh-openwrite', '0.2.40', '0.2.2-rc.5'), true)
    assert.equal(isExempted(ex, 'dsh-openwrite', '0.2.40', '0.3.0'), false)
    assert.equal(isExempted(ex, 'dsh-openwrite', '0.2.42', '0.2.2-rc.5'), false, '版本不同不豁免')
    assert.equal(isExempted(ex, 'missing', '1.0.0', '0.3.0'), false)
  })
  withTmp(dir => {
    assert.deepEqual(loadExemptions(dir), {}, '没有 compatibility.json → 空表')
    writeText(join(dir, 'compatibility.json'), '{ bad json')
    assert.deepEqual(loadExemptions(dir), {}, '坏 JSON → 空表不抛')
  })
})

// ── 3. profile 与插件目录解析 ──────────────────────────────────────────

test('resolvePluginDir：link:/file: 相对路径按 profile 解析，普通依赖走 node_modules', () => {
  withTmp(dir => {
    assert.equal(resolvePluginDir(dir, 'dsh-a', 'link:./local/a'), join(dir, 'local', 'a'))
    assert.equal(resolvePluginDir(dir, 'dsh-b', 'link:' + dir), dir, '绝对路径原样用')
    assert.equal(resolvePluginDir(dir, 'dsh-c', 'file:../c'), join(dirname(dir), 'c'))
    assert.equal(resolvePluginDir(dir, 'dsh-d', '^1.0.0'), join(dir, 'node_modules', 'dsh-d'))
  })
})

test('loadProfilePlugins：读 dependencies/optionalDependencies，读不到 package.json 的标 null', () => {
  withTmp(dir => {
    const profile = join(dir, 'profile')
    writeJson(join(profile, 'package.json'), {
      name: 'p',
      dependencies: { 'dsh-ok': '^1.0.0', 'dsh-link': 'link:./local/link' },
      optionalDependencies: { 'dsh-opt': '^1.0.0' },
    })
    writeJson(join(profile, 'node_modules', 'dsh-ok', 'package.json'), { name: 'dsh-ok', version: '1.2.3' })
    writeJson(join(profile, 'local', 'link', 'package.json'), { name: 'dsh-link', version: '0.1.0' })
    const list = loadProfilePlugins(profile)
    assert.equal(list.length, 3)
    const byName = Object.fromEntries(list.map(p => [p.name, p]))
    assert.equal(byName['dsh-ok'].meta.version, '1.2.3')
    assert.equal(byName['dsh-link'].meta.version, '0.1.0')
    assert.equal(byName['dsh-link'].dir, join(profile, 'local', 'link'))
    assert.equal(byName['dsh-opt'].meta, null, '目录缺失 → meta=null（由上层标 unreadable）')
  })
  withTmp(dir => {
    assert.throws(() => loadProfilePlugins(dir), /找不到 profile 的 package\.json/)
  })
})

// ── 4. 目标宿主目录与 exports 解析 ─────────────────────────────────────

test('resolveHostPackagesDir：认 @deepseek-ai 目录本身与隔离安装根/提取根', () => {
  withTmp(dir => {
    const scope = join(dir, 'node_modules', '@deepseek-ai')
    writeJson(join(scope, 'dsh-session', 'package.json'), { name: '@deepseek-ai/dsh-session', version: '0.3.0' })
    assert.equal(resolveHostPackagesDir(dir), scope)
    assert.equal(resolveHostPackagesDir(scope), scope)
    assert.equal(resolveHostPackagesDir(join(dir, 'nope')), null)
    assert.equal(resolveHostPackagesDir(join(dir, 'node_modules')), null, '缺 dsh-session 不算')
  })
})

test('exportKeysOf / isSubpathExported：exports 各形态与通配', () => {
  assert.equal(exportKeysOf(undefined), null, '无 exports 字段 → 不限制子路径')
  assert.deepEqual(exportKeysOf('./index.js'), ['.'])
  assert.deepEqual(exportKeysOf({ import: './a.js', require: './b.cjs' }), ['.'], '条件导出 → 只有根')
  assert.deepEqual(exportKeysOf({ '.': './index.js', './surface': './s.js' }), ['.', './surface'])

  const keys = ['.', './surface', './types']
  assert.equal(isSubpathExported(keys, 'surface'), true)
  assert.equal(isSubpathExported(keys, 'fork'), false)
  assert.equal(isSubpathExported(keys, 'surface/sub'), false)
  assert.equal(isSubpathExported(null, 'anything'), true, '无 exports 字段不拦')

  const wild = ['.', './*']
  assert.equal(isSubpathExported(wild, 'surface'), true)
  assert.equal(isSubpathExported(wild, 'a/b/c'), true)
  const prefixWild = ['.', './locale/*.json']
  assert.equal(isSubpathExported(prefixWild, 'locale/zh.json'), true)
  assert.equal(isSubpathExported(prefixWild, 'locale/zh.js'), false)
})

test('readExportedSymbols：读 export { } / export function / export * 保守返回 null', () => {
  withTmp(dir => {
    const f = join(dir, 'index.js')
    writeText(f, 'const a = 1; function b() {}\nexport { a, b as c };\nexport function d() {}\nexport class E {}\n')
    const syms = readExportedSymbols(f)
    assert.equal(syms.has('a'), true)
    assert.equal(syms.has('c'), true, 'as 别名取导出名')
    assert.equal(syms.has('d'), true)
    assert.equal(syms.has('E'), true)
    assert.equal(syms.has('b'), false)

    const star = join(dir, 'star.js')
    writeText(star, 'export * from "./x.js"\nexport const y = 1\n')
    assert.equal(readExportedSymbols(star), null, '有 export * 时无法确定，返回 null')
    assert.equal(readExportedSymbols(join(dir, 'missing.js')), null)
  })
})

// ── 5. 静态风险扫描 ────────────────────────────────────────────────────

/** 造一个假目标宿主（完整索引：有 @deepseek-ai/dsh 本体）与假插件。 */
function makeHost(root) {
  const scope = join(root, 'node_modules', '@deepseek-ai')
  writeJson(join(scope, 'dsh', 'package.json'), { name: '@deepseek-ai/dsh', version: '0.3.0-rc.2' })
  writeJson(join(scope, 'dsh-session', 'package.json'), {
    name: '@deepseek-ai/dsh-session',
    version: '0.3.0-rc.2',
    exports: { '.': './lib/index.js', './types': './lib/types/index.js' },
  })
  writeText(join(scope, 'dsh-session', 'lib', 'index.js'), 'export { SessionId, KNOWN_SESSION_EVENT_TYPES, checkSessionLog };\n')
  writeJson(join(scope, 'dsh-session-store', 'package.json'), {
    name: '@deepseek-ai/dsh-session-store',
    version: '0.3.0-rc.2',
    exports: { '.': './lib/index.js' },
  })
  writeText(join(scope, 'dsh-session-store', 'lib', 'index.js'), 'export { Session, SessionStore };\n')
  return scope
}

test('scanPluginRisks：子路径移除 / 缺失导出符号 / 已移除调用（split 形态）都报 fail', () => {
  withTmp(dir => {
    const scope = makeHost(dir)
    const hostIndex = loadHostPackageIndex(scope)
    const plugin = join(dir, 'plugin')
    writeJson(join(plugin, 'package.json'), { name: 'fake-plugin', version: '1.0.0' })
    writeText(join(plugin, 'lib', 'index.js'), [
      "import { SessionStore } from '@deepseek-ai/dsh-session/surface'",
      "import { SessionId, Session } from '@deepseek-ai/dsh-session'",
      "// 注释里的 Session.fromRestore( 不算",
      'const s = Session.create(SessionId("x"), [], undefined, 0, [])',
      'const r = Session.fromRestore(id, [], {}, 0)',
    ].join('\n'))
    const risks = scanPluginRisks(plugin, hostIndex)
    const kinds = risks.map(r => r.kind).sort()
    assert.ok(risks.every(r => r.severity === 'fail'))
    assert.ok(kinds.includes('subpath-removed'), 'dsh-session/surface 已移除')
    assert.ok(kinds.includes('missing-export'), 'Session 不在 dsh-session 导出面')
    assert.ok(kinds.includes('removed-api'), 'Session.create / fromRestore 已移除')
    // 注释行不误报：注释里只有 fromRestore 一处，不应单独产生证据
    const apiRisks = risks.filter(r => r.kind === 'removed-api')
    const evidence = apiRisks.flatMap(r => r.evidence)
    assert.ok(evidence.some(e => e.includes(':4')), 'Session.create 在第 4 行')
    assert.ok(evidence.some(e => e.includes(':5')), 'fromRestore 在第 5 行')
    assert.equal(evidence.some(e => e.includes(':3')), false, '注释行（第 3 行）不算')
  })
})

test('scanPluginRisks：legacy 形态不报 removed-api；缺失包只在索引完整时提示', () => {
  withTmp(dir => {
    const scope = join(dir, 'node_modules', '@deepseek-ai')
    writeJson(join(scope, 'dsh', 'package.json'), { name: '@deepseek-ai/dsh', version: '0.2.2' })
    writeJson(join(scope, 'dsh-session', 'package.json'), { name: '@deepseek-ai/dsh-session', version: '0.2.2' })
    writeText(join(scope, 'dsh-session', 'lib', 'index.js'), 'export { Session, SessionId };\n')
    const hostIndex = loadHostPackageIndex(scope)

    const plugin = join(dir, 'plugin')
    writeText(join(plugin, 'lib', 'index.js'), [
      "import { Session } from '@deepseek-ai/dsh-session'",
      "import { x } from '@deepseek-ai/dsh-not-installed'",
      'const s = Session.create(SessionId("x"))',
    ].join('\n'))
    const risks = scanPluginRisks(plugin, hostIndex)
    assert.equal(risks.some(r => r.kind === 'removed-api'), false, 'legacy 形态 Session.create 仍可用')
    const missing = risks.find(r => r.kind === 'missing-package')
    assert.ok(missing !== undefined, '完整索引下缺失包给 warn 提示')
    assert.equal(missing.severity, 'warn')

    // 不完整索引（没有 @deepseek-ai/dsh）→ 缺失包不报，避免噪音
    const partial = new Map([...hostIndex].filter(([k]) => k !== '@deepseek-ai/dsh'))
    const risks2 = scanPluginRisks(plugin, partial)
    assert.equal(risks2.some(r => r.kind === 'missing-package'), false)
  })
})

// ── 6. 端到端 scanCompat 与 CLI 冒烟 ───────────────────────────────────

test('scanCompat：兼容 / 不兼容 / 豁免 / 读不到 四类判定与汇总', () => {
  withTmp(dir => {
    const profile = join(dir, 'profile')
    writeJson(join(profile, 'package.json'), {
      name: 'p',
      dependencies: {
        'plug-ok': '^1.0.0',
        'plug-reject': '^1.0.0',
        'plug-exempt': '^1.0.0',
        'plug-missing': '^1.0.0',
      },
    })
    writeJson(join(profile, 'node_modules', 'plug-ok', 'package.json'), {
      name: 'plug-ok', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh-session': '>=0.2.0 <0.4.0' },
    })
    writeJson(join(profile, 'node_modules', 'plug-reject', 'package.json'), {
      name: 'plug-reject', version: '2.0.0', engines: { dsh: '>=0.2.0 <0.3.0-0' },
    })
    writeJson(join(profile, 'node_modules', 'plug-exempt', 'package.json'), {
      name: 'plug-exempt', version: '3.0.0', engines: { dsh: '>=0.2.0 <0.3.0-0' },
    })
    writeJson(join(profile, 'compatibility.json'), { 'plug-exempt@3.0.0': ['0.3.0-rc.2'] })

    const scope = makeHost(dir)
    const result = scanCompat({ profileDir: profile, target: '0.3.0-rc.2', hostDir: scope })
    const byName = Object.fromEntries(result.plugins.map(p => [p.name, p]))
    assert.equal(byName['plug-ok'].verdict, 'ok')
    assert.equal(byName['plug-reject'].verdict, 'reject')
    assert.equal(byName['plug-exempt'].verdict, 'exempted')
    assert.equal(byName['plug-missing'].verdict, 'unreadable')
    assert.deepEqual(
      { total: result.summary.total, ok: result.summary.ok, reject: result.summary.reject, exempted: result.summary.exempted, unreadable: result.summary.unreadable },
      { total: 4, ok: 1, reject: 1, exempted: 1, unreadable: 1 },
    )
    assert.equal(result.hostComplete, true)
    assert.equal(result.hostForm, 'split（0.3.x）')
  })
})

test('CLI 冒烟：--help 退出码 0；缺目标版本退出码 2；--json 输出可解析', () => {
  const cli = join(REPO, 'scripts', 'check-host-compat.mjs')
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--target/)

  const noTarget = spawnSync(process.execPath, [cli, '--profile', join(REPO, 'nope')], { encoding: 'utf8' })
  assert.equal(noTarget.status, 2)
  assert.match(noTarget.stderr, /目标版本/)

  withTmp(dir => {
    const profile = join(dir, 'profile')
    writeJson(join(profile, 'package.json'), { name: 'p', dependencies: { 'plug-ok': '^1.0.0' } })
    writeJson(join(profile, 'node_modules', 'plug-ok', 'package.json'), { name: 'plug-ok', version: '1.0.0' })
    const res = spawnSync(process.execPath, [cli, '--profile', profile, '--target', '0.3.0', '--json'], { encoding: 'utf8' })
    assert.equal(res.status, 0)
    const parsed = JSON.parse(res.stdout)
    assert.equal(parsed.target, '0.3.0')
    assert.equal(parsed.plugins.length, 1)
    assert.equal(parsed.plugins[0].verdict, 'ok')

    // 有 reject 时退出码 1
    writeJson(join(profile, 'node_modules', 'plug-bad', 'package.json'), { name: 'plug-bad', version: '1.0.0', engines: { dsh: '0.2.x' } })
    const pkg = JSON.parse(JSON.stringify({ name: 'p', dependencies: { 'plug-ok': '^1.0.0', 'plug-bad': '^1.0.0' } }))
    writeJson(join(profile, 'package.json'), pkg)
    const res2 = spawnSync(process.execPath, [cli, '--profile', profile, '--target', '0.3.0', '--json'], { encoding: 'utf8' })
    assert.equal(res2.status, 1)
    const parsed2 = JSON.parse(res2.stdout)
    assert.equal(parsed2.summary.reject, 1)
  })
})

// ── 运行 ──────────────────────────────────────────────────────────────
let pass = 0
let skipped = 0
for (const t of tests) {
  if (semver === null && NEEDS_SEMVER.has(t.name)) {
    console.log('  SKIP  ' + t.name + '（本机找不到 semver，跳过版本判定用例）')
    skipped += 1
    continue
  }
  try {
    t.fn()
    console.log('  PASS  ' + t.name)
    pass += 1
  } catch (error) {
    console.log('  FAIL  ' + t.name)
    console.log('        ' + String(error && error.message).split('\n').slice(0, 6).join('\n        '))
  }
}
const failed = tests.length - pass - skipped
console.log('\n' + (failed === 0 ? `全部通过（${pass}${skipped > 0 ? `，跳过 ${skipped}` : ''}）` : `失败 ${failed} / ${tests.length}`))
process.exit(failed === 0 ? 0 : 1)

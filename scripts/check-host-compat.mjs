#!/usr/bin/env node
// DSH 升级前兼容性扫描（scripts/check-host-compat.mjs）
//
// 动机：宿主每次升级（如 0.2.2 → 0.3.0）都会改契约面/包拆分/导出表，本机装的
// 几十个第三方插件里总有几个会被宿主**拒绝加载**（incompatible-version）或在
// 运行时炸（ERR_PACKAGE_PATH_NOT_EXPORTED / 缺失导出符号）。升级前先扫一遍，
// 就知道「哪些插件会挂、为什么挂、涉及哪些版本」，不必升级后一个个踩。
//
// 两层检查：
//   1. 版本判定（与宿主 @deepseek-ai/dsh-app-boot 的 evaluatePluginCompatibility
//      同规则）：
//        · engines.dsh 存在（字符串，或 { dsh: range }）→ 只看它，忽略 peer；
//        · 否则看 peerDependencies 里 @deepseek-ai/dsh 与 @deepseek-ai/dsh-*；
//        · semver 比较带 includePrerelease: true（预发布目标版本也能匹配）；
//        · profile 根的 compatibility.json 可豁免（name@version → 允许的 runtime 列表）。
//   2. 静态风险扫描（可选，给 --dsh-root / --host-packages 时）：
//        · 导入/require 了目标宿主目录里不存在的 @deepseek-ai/* 包（warn：可能未装全）；
//        · 导入了目标宿主 package.json exports 已移除的子路径（fail：必报
//          ERR_PACKAGE_PATH_NOT_EXPORTED，如 0.3.0 移除了 dsh-session/surface）；
//        · 从 @deepseek-ai/dsh-session 具名导入的运行时值在目标宿主导出面不存在
//          （fail：import 时报 SyntaxError / undefined）；
//        · 目标宿主已是拆包形态（有 dsh-session-store）时，命中 0.3.x 已移除的调用
//          Session.create 静态构造 / fromRestore 恢复接口（fail：运行时炸）。
//
// 用法：
//   node scripts/check-host-compat.mjs --target 0.3.0
//   node scripts/check-host-compat.mjs --target 0.3.0-rc.2 --dsh-root %TEMP%\dsh030
//   node scripts/check-host-compat.mjs --profile C:\path\to\profile --host-packages C:\path\to\@deepseek-ai --json
//   node scripts/check-host-compat.mjs --dsh-root <隔离安装根>     # 目标版本从宿主包读
//
// 退出码：存在不兼容（REJECT）或 fail 级静态风险 → 1；否则 0。用法错误 → 2。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ── 纯逻辑（导出供 tests/check-host-compat.test.mjs 单测） ──────────────

/** 加载 semver：优先用 profile 自带的（宿主依赖树里一定有），其次仓库/当前进程。 */
export function loadSemver(profileDir) {
  const anchors = []
  const addProfile = dir => {
    if (typeof dir !== 'string' || dir === '') return
    anchors.push(path.join(dir, 'package.json'))
    anchors.push(path.join(dir, 'node_modules', 'semver', 'package.json'))
  }
  addProfile(profileDir)
  addProfile(process.env.DSH_PROFILE)
  addProfile(path.join(homedir(), '.dsh', 'profiles', 'desktop'))
  anchors.push(path.join(REPO_ROOT, 'package.json'))
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      const mod = req('semver')
      if (mod !== null && typeof mod.satisfies === 'function') return mod
    } catch { /* 换下一个锚点 */ }
  }
  return null
}

/** engines.dsh 的取值：字符串，或 { dsh: range }（dsh.compatibility.dsh 形态）。 */
export function dshEngineRange(meta) {
  const eng = meta?.engines?.dsh
  if (typeof eng === 'string') return eng
  if (eng !== null && typeof eng === 'object' && typeof eng.dsh === 'string') return eng.dsh
  return null
}

/**
 * 按宿主 dsh-app-boot 的 evaluatePluginCompatibility 规则判定单个插件。
 * @param {object} meta 插件 package.json
 * @param {string} target 目标 DSH 版本
 * @param {(version: string, range: string) => boolean} satisfies 带 includePrerelease 的 semver 判定
 * @returns {{ok: boolean, basis: 'engines.dsh'|'peerDependencies'|'none', unmet: Record<string,string>}}
 */
export function evaluatePluginCompat(meta, target, satisfies) {
  const range = dshEngineRange(meta)
  if (range !== null) {
    const ok = satisfies(target, range) === true
    return { ok, basis: 'engines.dsh', unmet: ok ? {} : { 'engines.dsh': range } }
  }
  const peers = meta?.peerDependencies
  if (peers === null || typeof peers !== 'object') return { ok: true, basis: 'none', unmet: {} }
  const unmet = {}
  let seen = 0
  for (const [name, r] of Object.entries(peers)) {
    if (typeof r !== 'string') continue
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    seen += 1
    if (satisfies(target, r) !== true) unmet[name] = r
  }
  return { ok: Object.keys(unmet).length === 0, basis: seen === 0 ? 'none' : 'peerDependencies', unmet }
}

/** 读 profile 根的 compatibility.json（宿主豁免表：name@version → 允许的 runtime 版本列表）。 */
export function loadExemptions(profileDir) {
  const file = path.join(profileDir, 'compatibility.json')
  if (existsSync(file) === false) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 该插件版本是否被 compatibility.json 豁免到目标版本。 */
export function isExempted(exemptions, name, version, target) {
  const list = exemptions[`${name}@${version}`]
  return Array.isArray(list) && list.includes(target)
}

/** profile dependencies 的声明值 → 插件目录（支持 link: / file: 本地路径）。 */
export function resolvePluginDir(profileDir, name, spec) {
  if (typeof spec === 'string' && (spec.startsWith('link:') || spec.startsWith('file:'))) {
    const raw = spec.slice(spec.indexOf(':') + 1)
    return path.isAbsolute(raw) ? raw : path.resolve(profileDir, raw)
  }
  return path.join(profileDir, 'node_modules', name)
}

/** 读 profile 的 dependencies/optionalDependencies 并解析每个插件目录与 package.json。 */
export function loadProfilePlugins(profileDir) {
  const pkgFile = path.join(profileDir, 'package.json')
  if (existsSync(pkgFile) === false) throw new Error(`找不到 profile 的 package.json：${pkgFile}`)
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
  } catch (error) {
    throw new Error(`profile 的 package.json 不是合法 JSON：${String(error.message)}`)
  }
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) }
  const plugins = []
  for (const [name, spec] of Object.entries(deps)) {
    const dir = resolvePluginDir(profileDir, name, spec)
    let meta = null
    try {
      meta = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    } catch { /* 目录缺失或 package.json 坏了 → meta 留 null，由调用方标 unreadable */ }
    plugins.push({ name, spec, dir, meta })
  }
  return plugins
}

/**
 * 解析目标宿主包目录：可以传 @deepseek-ai 目录本身，也可以传隔离安装根 / 提取根。
 * @returns {string | null} 含 dsh-session/package.json 的 @deepseek-ai 目录
 */
export function resolveHostPackagesDir(rootOrDir) {
  if (typeof rootOrDir !== 'string' || rootOrDir === '') return null
  const candidates = [
    rootOrDir,
    path.join(rootOrDir, 'node_modules', '@deepseek-ai'),
    path.join(rootOrDir, 'dsh', 'node_modules', '@deepseek-ai'),
    path.join(rootOrDir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai'),
  ]
  for (const c of candidates) {
    try {
      if (statSync(c).isDirectory() && existsSync(path.join(c, 'dsh-session', 'package.json'))) return c
    } catch { /* 继续下一个 */ }
  }
  return null
}

/** 从 package.json 的 exports 字段算出「允许的子路径键」；无 exports 字段返回 null（不限制）。 */
export function exportKeysOf(exportsField) {
  if (exportsField === undefined || exportsField === null) return null
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) return ['.']
  const keys = Object.keys(exportsField)
  if (keys.length === 0) return null
  const isSubpathMap = keys.every(k => k === '.' || k.startsWith('./'))
  return isSubpathMap ? keys : ['.']
}

/** 子路径（不含 '@deepseek-ai/<pkg>/' 前缀，如 'surface'）是否被 exports 键覆盖（含 * 通配）。 */
export function isSubpathExported(keys, subpath) {
  if (keys === null) return true
  const want = './' + subpath
  return keys.some(k => {
    if (k === want) return true
    const star = k.indexOf('*')
    if (star < 0) return false
    const prefix = k.slice(0, star)
    const suffix = k.slice(star + 1)
    return want.startsWith(prefix) && want.endsWith(suffix) && want.length >= prefix.length + suffix.length
  })
}

/**
 * 读目标宿主包 lib/index.js 的导出名集合（粗粒度静态提取，用于「具名导入符号是否还在」）。
 * 含 `export * from` 时无法确定 → 返回 null（调用方跳过符号检查）。
 */
export function readExportedSymbols(file) {
  if (existsSync(file) === false) return null
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (/export\s+\*\s+from/.test(text)) return null
  const out = new Set()
  for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const raw of m[1].split(',')) {
      const part = raw.trim()
      if (part === '') continue
      const name = /\s+as\s+/.test(part) ? part.split(/\s+as\s+/).pop().trim() : part
      if (name !== '') out.add(name)
    }
  }
  for (const m of text.matchAll(/^export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z0-9_$]+)/gm)) out.add(m[1])
  if (/\bexport\s+default\b/.test(text)) out.add('default')
  return out
}

/** 目标宿主 @deepseek-ai 目录 → Map<包名, {name, dir, meta, exportsKeys, symbols}>。 */
export function loadHostPackageIndex(hostDir) {
  const index = new Map()
  let names = []
  try {
    names = readdirSync(hostDir)
  } catch {
    return index
  }
  for (const short of names) {
    const dir = path.join(hostDir, short)
    let meta = null
    try {
      meta = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
    } catch {
      continue
    }
    const name = typeof meta.name === 'string' && meta.name !== '' ? meta.name : '@deepseek-ai/' + short
    index.set(name, {
      name,
      dir,
      meta,
      exportsKeys: exportKeysOf(meta.exports),
      symbols: readExportedSymbols(path.join(dir, 'lib', 'index.js')),
    })
  }
  return index
}

// ── 静态扫描 ────────────────────────────────────────────────────────────

const SCAN_SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '.turbo', 'docs', 'doc', 'examples', 'example', 'tests', 'test', '__tests__'])
const SCAN_FILE_RE = /\.(?:js|mjs|cjs)$/
const SCAN_SKIP_FILE_RE = /(?:\.test\.|\.spec\.|\.d\.ts$|\.map$|^probe-)/

function collectSourceFiles(dir) {
  const out = []
  const walk = (d, depth) => {
    if (depth > 8) return
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) {
        if (SCAN_SKIP_DIRS.has(e.name) || e.name.startsWith('.diag-tmp')) continue
        walk(p, depth + 1)
      } else if (e.isFile()) {
        if (SCAN_FILE_RE.test(e.name) === false || SCAN_SKIP_FILE_RE.test(e.name)) continue
        try {
          if (statSync(p).size > 4_000_000) continue
        } catch {
          continue
        }
        out.push(p)
      }
    }
  }
  walk(dir, 0)
  return out
}

const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:(\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+)?['"](@deepseek-ai\/[^'"]+)['"]/g
const DYN_RE = /(?:import|require)\s*\(\s*['"](@deepseek-ai\/[^'"]+)['"]\s*\)/g

/**
 * 扫描单个插件目录里对 @deepseek-ai/* 的导入风险。
 * @returns {Array<{kind: string, severity: 'fail'|'warn', detail: string, evidence: string[]}>}
 */
export function scanPluginRisks(dir, hostIndex) {
  const risks = new Map()
  const add = (key, severity, detail, evidence) => {
    const cur = risks.get(key)
    if (cur === undefined) risks.set(key, { kind: key.split('|')[0], severity, detail, evidence: [evidence] })
    else if (cur.evidence.length < 3 && cur.evidence.includes(evidence) === false) cur.evidence.push(evidence)
  }
  const splitForm = hostIndex.has('@deepseek-ai/dsh-session-store')
  // 目标宿主目录不完整（例如逐包解压的临时目录没有 @deepseek-ai/dsh 本体）时，
  // 「缺失包」提示全是噪音——只在索引完整时检查包存在性。
  const complete = hostIndex.has('@deepseek-ai/dsh')
  for (const file of collectSourceFiles(dir)) {
    const rel = path.relative(dir, file).replace(/\\/g, '/')
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i]
      const lineNo = i + 1
      // 注释行里提到的 API 名不是调用（.dsh-plugin/index.mjs 的说明文字就写着
      // `Session.fromRestore(..., this.projections)`）——跳过整行注释。
      const trimmed = rawLine.trim()
      const line = (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) ? '' : rawLine
      IMPORT_RE.lastIndex = 0
      let m
      while ((m = IMPORT_RE.exec(line)) !== null) {
        const spec = m[1] ?? ''
        const mod = m[2]
        const parts = mod.split('/')
        const base = '@deepseek-ai/' + parts[1]
        const sub = parts.slice(2).join('/')
        const info = hostIndex.get(base)
        if (info === undefined) {
          if (complete) add(`missing-package|${base}`, 'warn', `导入了目标宿主目录里没有的包 ${base}（若目标宿主确实不装它，加载会失败）`, `${rel}:${lineNo}`)
          continue
        }
        if (sub !== '' && isSubpathExported(info.exportsKeys, sub) === false) {
          add(`subpath-removed|${mod}`, 'fail', `导入了目标宿主 exports 已移除的子路径 ${mod}（运行时报 ERR_PACKAGE_PATH_NOT_EXPORTED）`, `${rel}:${lineNo}`)
          continue
        }
        if (base === '@deepseek-ai/dsh-session' && sub === '' && info.symbols !== null && spec.startsWith('{')) {
          const brace = spec.match(/\{([^}]*)\}/)
          if (brace !== null) {
            for (const raw of brace[1].split(',')) {
              const part = raw.trim()
              if (part === '' || part.startsWith('type ')) continue
              const sym = part.split(/\s+as\s+/)[0].trim()
              if (sym === '' || info.symbols.has(sym)) continue
              add(`missing-export|${base}|${sym}`, 'fail', `从 ${base} 具名导入了目标宿主已不导出的符号 ${sym}（0.3.0 把它拆去了 dsh-session-store 等包）`, `${rel}:${lineNo}`)
            }
          }
        }
      }
      DYN_RE.lastIndex = 0
      while ((m = DYN_RE.exec(line)) !== null) {
        const mod = m[1]
        const parts = mod.split('/')
        const base = '@deepseek-ai/' + parts[1]
        const sub = parts.slice(2).join('/')
        const info = hostIndex.get(base)
        if (info === undefined) {
          if (complete) add(`missing-package|${base}`, 'warn', `动态导入了目标宿主目录里没有的包 ${base}（若目标宿主确实不装它，加载会失败）`, `${rel}:${lineNo}`)
          continue
        }
        if (sub !== '' && isSubpathExported(info.exportsKeys, sub) === false) {
          add(`subpath-removed|${mod}`, 'fail', `动态导入了目标宿主 exports 已移除的子路径 ${mod}（运行时报 ERR_PACKAGE_PATH_NOT_EXPORTED）`, `${rel}:${lineNo}`)
        }
      }
      if (splitForm) {
        if (/\bSession\.create\s*\(/.test(line)) {
          add('removed-api|Session.create', 'fail', '调用了 0.3.x 已移除的 Session.create 静态构造（改用 dsh-session-data 的 ArraySessionData/checkSessionLog + Session.fromData）', `${rel}:${lineNo}`)
        }
        if (/\.fromRestore\s*\(/.test(line)) {
          add('removed-api|fromRestore', 'fail', '调用了 0.3.x 已移除的 fromRestore 恢复接口（改用 Session.fromData(data, { mode, projections })）', `${rel}:${lineNo}`)
        }
      }
    }
  }
  return [...risks.values()]
}

// ── 汇总扫描 ────────────────────────────────────────────────────────────

/**
 * 全量扫描：版本判定 + 静态风险 + 豁免。
 * @param {object} opts { profileDir, target, hostDir?: string }
 */
export function scanCompat({ profileDir, target, hostDir = null }) {
  const semver = loadSemver(profileDir)
  if (semver === null) throw new Error('加载不到 semver（profile 的 node_modules 里应该有；可用 npm i -g semver 兜底）')
  const satisfies = (version, range) => {
    try {
      return semver.satisfies(version, range, { includePrerelease: true }) === true
    } catch {
      return false
    }
  }
  const hostIndex = hostDir === null ? null : loadHostPackageIndex(hostDir)
  const exemptions = loadExemptions(profileDir)
  const plugins = loadProfilePlugins(profileDir)
  const rows = []
  for (const p of plugins) {
    if (p.meta === null) {
      rows.push({
        name: p.name, version: null, dir: p.dir, verdict: 'unreadable', basis: 'none',
        unmet: {}, exemption: false, risks: [],
        reason: '读不到插件 package.json（目录缺失或损坏）',
      })
      continue
    }
    const version = typeof p.meta.version === 'string' ? p.meta.version : '?'
    const compat = evaluatePluginCompat(p.meta, target, satisfies)
    const exempted = compat.ok === false && isExempted(exemptions, p.name, version, target)
    const risks = hostIndex === null ? [] : scanPluginRisks(p.dir, hostIndex)
    rows.push({
      name: p.name,
      version,
      dir: p.dir,
      verdict: exempted ? 'exempted' : (compat.ok ? 'ok' : 'reject'),
      basis: compat.basis,
      unmet: compat.unmet,
      exemption: exempted,
      risks,
    })
  }
  rows.sort((a, b) => {
    const rank = { reject: 0, unreadable: 1, exempted: 2, ok: 3 }
    return (rank[a.verdict] ?? 9) - (rank[b.verdict] ?? 9) || a.name.localeCompare(b.name)
  })
  const summary = {
    total: rows.length,
    ok: rows.filter(r => r.verdict === 'ok').length,
    reject: rows.filter(r => r.verdict === 'reject').length,
    exempted: rows.filter(r => r.verdict === 'exempted').length,
    unreadable: rows.filter(r => r.verdict === 'unreadable').length,
    riskyFail: rows.filter(r => r.risks.some(x => x.severity === 'fail')).length,
    riskyWarn: rows.filter(r => r.risks.some(x => x.severity === 'warn')).length,
    scanned: hostIndex !== null,
  }
  const hostComplete = hostIndex !== null && hostIndex.has('@deepseek-ai/dsh')
  return {
    profileDir,
    target,
    hostDir,
    hostForm: hostIndex === null ? null : (hostIndex.has('@deepseek-ai/dsh-session-store') ? 'split（0.3.x）' : 'legacy（0.2.x）'),
    hostComplete,
    plugins: rows,
    summary,
  }
}

function describeVerdict(row, target) {
  if (row.verdict === 'unreadable') return row.reason ?? '读不到插件 package.json'
  if (row.verdict === 'exempted') return `版本判定不通过，但 compatibility.json 已豁免到 ${target}`
  if (row.verdict === 'ok') {
    if (row.basis === 'engines.dsh') return 'engines.dsh 满足'
    if (row.basis === 'peerDependencies') return 'peerDependencies 的 @deepseek-ai/dsh* 区间满足'
    return '未声明 engines.dsh / dsh* peer（宿主不拦）'
  }
  const parts = Object.entries(row.unmet).map(([k, v]) => `${k} 要求 "${v}"`)
  return `${row.basis === 'engines.dsh' ? 'engines.dsh' : 'peerDependencies'} 不满足目标 ${target}：${parts.join('；')}`
}

function formatReport(result, { verbose = false } = {}) {
  const lines = []
  lines.push('DSH 升级前兼容性扫描')
  lines.push(`  profile：${result.profileDir}（${result.summary.total} 个依赖）`)
  lines.push(`  目标版本：${result.target}`)
  lines.push(result.hostDir === null
    ? '  目标宿主包目录：（未提供 --dsh-root / --host-packages，跳过静态导入扫描）'
    : `  目标宿主包目录：${result.hostDir}（形态：${result.hostForm}${result.hostComplete ? '' : '；不完整，缺 @deepseek-ai/dsh 本体，已跳过「缺失包」检查'}）`)
  lines.push('  判定规则：engines.dsh 优先（否则 @deepseek-ai/dsh* peer）；includePrerelease=true；compatibility.json 可豁免')
  lines.push('')
  for (const row of result.plugins) {
    if (row.verdict === 'ok' && row.risks.length === 0 && verbose === false) continue
    const tag = row.verdict === 'reject' ? '[不兼容]' : row.verdict === 'exempted' ? '[已豁免]' : row.verdict === 'unreadable' ? '[读不到]' : '[兼容·有风险]'
    lines.push(`${tag} ${row.name}@${row.version ?? '?'}`)
    lines.push(`  判定：${describeVerdict(row, result.target)}`)
    if (row.risks.length > 0) {
      for (const r of row.risks) {
        lines.push(`  ${r.severity === 'fail' ? '[必挂]' : '[提示]'} ${r.detail}`)
        if (r.evidence.length > 0) lines.push(`         证据：${r.evidence.join('，')}`)
      }
    }
    lines.push('')
  }
  if (verbose) {
    for (const row of result.plugins) {
      if (row.verdict !== 'ok' || row.risks.length > 0) continue
      lines.push(`[兼容] ${row.name}@${row.version ?? '?'}（${describeVerdict(row, result.target)}）`)
    }
    lines.push('')
  }
  const s = result.summary
  lines.push(`汇总：${s.total} 个插件｜兼容 ${s.ok}｜不兼容 ${s.reject}｜已豁免 ${s.exempted}｜读不到 ${s.unreadable}`
    + (s.scanned ? `｜有必挂静态风险 ${s.riskyFail}｜有提示 ${s.riskyWarn}` : '｜静态扫描未执行'))
  return lines.join('\n')
}

// ── CLI ─────────────────────────────────────────────────────────────────

const HELP = `DSH 升级前兼容性扫描（本机已装插件 × 目标宿主版本）。

用法: node scripts/check-host-compat.mjs [选项]

  --target <ver>          目标 DSH 版本（如 0.3.0 或 0.3.0-rc.2）。未给时从 --dsh-root /
                          --host-packages 里的 @deepseek-ai/dsh/package.json 读。
  --profile <dir>         profile 目录（默认 %DSH_PROFILE% 或 ~/.dsh/profiles/desktop）
  --dsh-root <dir>        目标宿主安装根 / 隔离安装根 / 提取根（自动找 @deepseek-ai 目录，
                          用于静态导入扫描；与 --host-packages 二选一）
  --host-packages <dir>   直接指定目标宿主的 @deepseek-ai 目录
  --only <子串>           只扫名字含该子串的插件
  --json                  机器可读输出
  --verbose               连兼容的插件也逐条列出
  --help, -h              显示本帮助

退出码：有 REJECT / 读不到 / fail 级静态风险 → 1；否则 0。`

function parseArgs(argv) {
  const opts = { target: null, profile: null, dshRoot: null, hostPackages: null, only: null, json: false, verbose: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const next = () => {
      const v = argv[i + 1]
      if (v === undefined) throw new Error(`选项 ${a} 缺少参数值`)
      i += 1
      return v
    }
    if (a === '--target') opts.target = next()
    else if (a === '--profile') opts.profile = next()
    else if (a === '--dsh-root') opts.dshRoot = next()
    else if (a === '--host-packages') opts.hostPackages = next()
    else if (a === '--only') opts.only = next()
    else if (a === '--json') opts.json = true
    else if (a === '--verbose') opts.verbose = true
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`未知选项：${a}`)
  }
  return opts
}

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error('[check-host-compat] ' + String(error.message))
    console.error('用 --help 查看用法。')
    return 2
  }
  if (opts.help) {
    console.log(HELP)
    return 0
  }
  const profileDir = opts.profile ?? process.env.DSH_PROFILE ?? path.join(homedir(), '.dsh', 'profiles', 'desktop')

  let hostDir = null
  if (opts.hostPackages !== null) {
    hostDir = resolveHostPackagesDir(opts.hostPackages)
    if (hostDir === null) {
      console.error(`[check-host-compat] --host-packages 指向的目录里找不到 @deepseek-ai 包：${opts.hostPackages}`)
      return 2
    }
  } else if (opts.dshRoot !== null) {
    hostDir = resolveHostPackagesDir(opts.dshRoot)
    if (hostDir === null) {
      console.error(`[check-host-compat] --dsh-root 指向的目录里找不到 @deepseek-ai 包：${opts.dshRoot}`)
      return 2
    }
  }

  let target = opts.target
  if (target === null && hostDir !== null) {
    const hostIndex = loadHostPackageIndex(hostDir)
    const dsh = hostIndex.get('@deepseek-ai/dsh')
    if (dsh !== undefined && typeof dsh.meta.version === 'string') target = dsh.meta.version
  }
  if (typeof target !== 'string' || target === '') {
    console.error('[check-host-compat] 必须给出目标版本：--target <ver>，或用 --dsh-root / --host-packages 指向目标宿主')
    return 2
  }

  let result
  try {
    result = scanCompat({ profileDir, target, hostDir })
  } catch (error) {
    console.error('[check-host-compat] ' + String(error.message))
    return 2
  }
  if (opts.only !== null) {
    const needle = opts.only.toLowerCase()
    result.plugins = result.plugins.filter(p => p.name.toLowerCase().includes(needle))
    const s = result.summary
    s.total = result.plugins.length
    s.ok = result.plugins.filter(r => r.verdict === 'ok').length
    s.reject = result.plugins.filter(r => r.verdict === 'reject').length
    s.exempted = result.plugins.filter(r => r.verdict === 'exempted').length
    s.unreadable = result.plugins.filter(r => r.verdict === 'unreadable').length
    s.riskyFail = result.plugins.filter(r => r.risks.some(x => x.severity === 'fail')).length
    s.riskyWarn = result.plugins.filter(r => r.risks.some(x => x.severity === 'warn')).length
  }
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(formatReport(result, { verbose: opts.verbose }))
  }
  const bad = result.summary.reject + result.summary.unreadable + result.summary.riskyFail
  return bad > 0 ? 1 : 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code }).catch(error => {
    console.error('[check-host-compat] 运行失败：' + String(error?.stack ?? error))
    process.exitCode = 2
  })
}

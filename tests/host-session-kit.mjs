// 宿主会话接口的双形态适配层（测试 / 自检共用）。
//
// DSH 0.3.0 把 Session 插件拆了：`Session` / `SessionStore` / `appendPluginRecord` /
// `pluginRecordOf` 从 `@deepseek-ai/dsh-session` 移到新包 `@deepseek-ai/dsh-session-store`；
// `Session.fromRestore(...)` 换成 `Session.fromData(data, { mode, projections })`，
// `Session.create` 移除；纯内存构造需要 `@deepseek-ai/dsh-session-data` 的 `ArraySessionData`。
// 0.2.x（legacy）保持旧形状。这里按「宿主有没有 dsh-session-store 包」探测形态，
// 给测试/自检脚本一套统一入口——**能力探测优先，不硬编码版本号**。
//
// 契约：
//   - legacy（0.2.x）：Session.create / Session.fromRestore 直接用 dsh-session；
//   - split（0.3.x）：Session 从 dsh-session-store 取；内存会话走
//     checkSessionLog → ArraySessionData → Session.fromData；
//   - 找不到宿主返回 null（调用方按原语义 SKIP）。

import { findHostPackage, findHostSessionPackage, toFileUrl } from './host-pkg.mjs'

/** 0.3.x 纯内存会话需要一个 SessionDataService 形状的宿主对象；测试不读状态，给空实现即可。 */
const SESSION_DATA_STUB = {
  getState: () => undefined,
  getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }),
}

/**
 * 加载宿主会话套件（双形态统一入口）。
 * @returns {Promise<null | {
 *   form: 'legacy' | 'split',
 *   Session: Function, SessionStore: Function, SessionId: Function, SessionLogOffset: Function,
 *   KNOWN_SESSION_EVENT_TYPES: Set<string>,
 *   appendPluginRecord: Function | undefined, pluginRecordOf: Function | undefined,
 *   makeMemorySession: (opts: object) => object, restoreSession: (opts: object) => object,
 * }>}
 */
export async function loadHostSessionKit() {
  const sessionPkg = findHostSessionPackage()
  if (sessionPkg === null) return null
  const storePkg = findHostPackage('dsh-session-store')
  const split = storePkg !== null

  const session = await import(toFileUrl(sessionPkg))
  const store = split ? await import(toFileUrl(storePkg)) : session

  const Session = store.Session
  const SessionStore = store.SessionStore
  const appendPluginRecord = store.appendPluginRecord ?? session.appendPluginRecord
  const pluginRecordOf = store.pluginRecordOf ?? session.pluginRecordOf
  const { SessionId, SessionLogOffset, KNOWN_SESSION_EVENT_TYPES } = session
  if (typeof Session !== 'function' || typeof SessionStore !== 'function' || typeof SessionId !== 'function' || typeof SessionLogOffset !== 'function') {
    return null
  }

  let ArraySessionData = null
  let checkSessionLog = null
  if (split) {
    const dataPkg = findHostPackage('dsh-session-data')
    if (dataPkg === null) return null
    const dataMod = await import(toFileUrl(dataPkg))
    ArraySessionData = dataMod.ArraySessionData
    checkSessionLog = session.checkSessionLog
    if (typeof ArraySessionData !== 'function' || typeof checkSessionLog !== 'function') return null
  }

  /**
   * 造一个内存会话。
   * @param {object} opts
   * @param {string} opts.id 会话 id
   * @param {object[]} [opts.projections] 消息投影
   * @param {object[]} [opts.seed] 已有事件（restore 用）
   * @param {object} [opts.header] 会话头（restore 用）
   * @param {number} [opts.inheritedEventCount] 继承切点
   * @param {boolean} [opts.restore] true=恢复已有日志；false=新建空会话
   */
  function makeMemorySession({ id, projections = [], seed = [], header = undefined, inheritedEventCount = 0, restore = false }) {
    const sid = SessionId(id)
    const offset = SessionLogOffset(inheritedEventCount)
    if (!split) {
      return restore
        ? Session.fromRestore(sid, seed, header, offset, 'shared-frozen', projections)
        : Session.create(sid, seed, header, offset, projections)
    }
    const log = checkSessionLog(sid, header, seed, offset, restore ? 'shared-frozen' : 'snapshot')
    const data = new ArraySessionData(log, SESSION_DATA_STUB)
    return Session.fromData(data, { mode: restore ? 'restore' : 'create', projections })
  }

  return {
    form: split ? 'split' : 'legacy',
    Session,
    SessionStore,
    SessionId,
    SessionLogOffset,
    KNOWN_SESSION_EVENT_TYPES,
    appendPluginRecord,
    pluginRecordOf,
    makeMemorySession,
    restoreSession: opts => makeMemorySession({ ...opts, restore: true }),
  }
}

/**
 * 加载持久化闭环所需的全套宿主件（cordis + jsonl 后端 + SessionStore + split 时的
 * sessionData provider）。找不到必要包返回 null。
 * @returns {Promise<null | object>}
 */
export async function loadHostPersistenceKit() {
  const sessionPkg = findHostSessionPackage()
  const persistencePkg = findHostPackage('dsh-session-persistence')
  const jsonlPkg = findHostPackage('dsh-session-persistence-jsonl')
  const cordisPkg = findHostPackage('cordis')
  if (sessionPkg === null || persistencePkg === null || jsonlPkg === null || cordisPkg === null) return null

  const storePkg = findHostPackage('dsh-session-store')
  const split = storePkg !== null
  const sessionMod = await import(toFileUrl(sessionPkg))
  const storeMod = split ? await import(toFileUrl(storePkg)) : sessionMod
  const persistenceMod = await import(toFileUrl(persistencePkg))
  const jsonlModule = await import(toFileUrl(jsonlPkg))
  const JsonlSessionPersistence = jsonlModule.default ?? jsonlModule
  const { Context } = await import(toFileUrl(cordisPkg))

  let SessionDataPersisted = null
  if (split) {
    const dataPersistedPkg = findHostPackage('dsh-session-data-persisted')
    if (dataPersistedPkg === null) return null
    const mod = await import(toFileUrl(dataPersistedPkg))
    SessionDataPersisted = mod.default ?? mod.PersistedSessionDataService ?? mod
    if (typeof SessionDataPersisted !== 'function') return null
  }

  const Session = storeMod.Session
  const SessionStore = storeMod.SessionStore
  const { SessionId, SessionLogOffset } = sessionMod
  if (typeof Session !== 'function' || typeof SessionStore !== 'function') return null

  /**
   * 在真 Cordis 上下文上装配「jsonl 后端 +（0.3.x）sessionData provider + SessionStore」。
   * 与 0.2.x 的差异只在多挂一个 sessionData provider。
   */
  async function installStack(ctx, { root, compression = 'zstd' }) {
    await ctx.plugin(JsonlSessionPersistence, { root, compression })
    if (split) await ctx.plugin(SessionDataPersisted)
    await ctx.plugin(SessionStore)
  }

  /**
   * 造一个被持久化的会话：0.2.x = prepare(id, meta) → persistence.create → enter/announce；
   * 0.3.x = sessionData.create(id, meta) → sessions.prepare(data, {mode:'create'}) → enter/announce。
   */
  async function preparePersistedSession(ctx, sessionId, cwd) {
    const sessions = ctx.get('sessions')
    if (!split) {
      const persistence = ctx.get('sessionPersistence')
      const session = sessions.prepare(sessionId, { meta: { cwd } })
      const handle = await persistence.create(session.header)
      sessions.enter(session)
      sessions.announce(session)
      return { session, handle }
    }
    const data = await ctx.sessionData.create(SessionId(sessionId), { cwd })
    const session = sessions.prepare(data, { mode: 'create' })
    sessions.enter(session)
    sessions.announce(session)
    // 0.3.x 的写句柄挂在 PersistedSessionData 上（TS private，运行时字段存在）
    return { session, handle: data.handle }
  }

  return {
    form: split ? 'split' : 'legacy',
    Context,
    JsonlSessionPersistence,
    SessionDataPersisted,
    Session,
    SessionStore,
    SessionId,
    SessionLogOffset,
    validateStoredEvents: persistenceMod.validateStoredEvents,
    installStack,
    preparePersistedSession,
  }
}

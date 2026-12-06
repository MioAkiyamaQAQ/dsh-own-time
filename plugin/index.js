/**
 * dsh-own-time —— 让它有自己的时间
 *
 * 五件事：
 *
 *   1. 有自己的钟。nextAt 存在 pulse-state.json 里，进程重启不重置；
 *      检查器每几分之一跳醒一次看一眼，到点才真跳。
 *   2. 带着上一次的自己醒来。提示词里有上次说过的原话、上次在做的事、
 *      憋着没说的话。
 *   3. 憋着的话能存下来。静默期醒了就往 life/pending.md 记一行，下一次读它。
 *   4. 醒来不是"问一句要不要说话"，而是给它一段时间做事，做完再决定说不说。
 *   5. 不骗人。dryRun 真不跑；silent / spoke 只认这一轮新增的回复；
 *      whenIdle 有超时；找 target 两种门牌号都试，找不到才 resume。
 *
 * 说话不需要额外投递：往目标会话塞一条自己产的提示，回话就出现在
 * 那个会话里。所以「一次醒」= 一次 turn。
 *
 * 记账读的是会话存档：跳之前记下最后一条事件的 seq，跳完从存档里取这一轮的
 * assistant 文本、工具数、事件数。
 *
 * 数据只在本机：读 <home>/.dsh/sessions 下的会话存档，写 life/ 下的日志与状态，
 * 不发起任何网络请求。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { execFile } from 'node:child_process'

export const name = 'dsh-own-time'
// cordis 4.1 严格语义：不在这里声明，读 ctx.agents 会抛「cannot get property agents without inject」
export const inject = ['agents']

const DEFAULTS = {
  enabled: true,
  intervalMin: 90, // 多久醒一次
  jitterMin: 10, // 每次往后抖这么多分钟（0 到 N），别像个闹钟
  checkEveryMin: 5, // 检查器多久看一眼表
  quietWindows: [
    // 下面是默认值，按你自己的作息改
    [23, 8], // 晚上 11 点到早上 8 点：睡觉
  ],
  actMin: 30, // 她这么近说过话就别插嘴
  minGapMin: 45, // 两次开口至少隔这么久
  maxPerDay: 6, // 一天最多开口几次（沉默的醒来不算）
  maxWokePerDay: 9, // 一天最多醒几次（醒着的时段越长，这个数要放大）
  dailySpeakFloor: 1, // 保底：每天至少主动开口几次
  floorAfterSilent: 2, // 当天放行过、但没开口的跳数到这条线，保底就上（被闸门 actMin 拦掉的不算）
  scanSessions: 6, // 扫最近几个会话找她
  skipDirs: ['heartbeat-data'], // 这些会话目录不算她的
  targetSessionId: '', // 想看死某个会话时才填
  logFile: '',
  dryRun: false, // 只判断不说（真不跑 followup）
  allowResume: true, // 2026-11-30 定过：不加 resume（会白烧一整轮），no-target 是正常行为
  lateCapMin: 360, // 错过超过这么久就当"算了"，重新排下一次
  turnTimeoutMin: 15, // 一轮最多等她这么久；看片抽帧那种慢活 5 分钟不够
  withContext: true, // 醒来先巡视（可以关掉，只留时间）
  foregroundCmd: '', // 可选：取"屏幕前开着什么"的命令（可执行文件或脚本），留空就不取
  foregroundArgs: [], // 上面那条命令的参数，例如 ['-NoProfile','-File','C:\\path\\fg.ps1']
  boardFile: '', // 可选：外部留言板的文件路径，留空就不读
}

const pad = (n) => String(n).padStart(2, '0')
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const clock = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const rand = (max) => Math.floor(Math.random() * (Math.max(0, Number(max) || 0) + 1))

function log(msg) {
  try {
    console.log('[dsh-own-time] ' + msg)
  } catch {
    /* 忽略 */
  }
}

function resolveLog(config) {
  if (typeof config.logFile === 'string' && config.logFile.trim() !== '') return config.logFile.trim()
  const ws = process.env.PULSE_WORKSPACE || path.join(os.homedir(), 'ai-workspace')
  const base = fs.existsSync(path.join(ws, 'tools')) ? ws : os.homedir()
  return path.join(base, 'life', 'pulse-log.jsonl')
}

const lifeDirOf = (config) => path.dirname(resolveLog(config))
const statePathOf = (config) => path.join(lifeDirOf(config), 'pulse-state.json')

function readLog(file) {
  try {
    if (!fs.existsSync(file)) return []
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .slice(-400)
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function appendLog(file, entry) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8')
  } catch (error) {
    log('写日志失败：' + (error && error.message))
  }
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {}
  } catch {
    return {}
  }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    log('写状态失败：' + (error && error.message))
  }
}

// ── 找她的会话
function sessionsRoot() {
  return path.join(os.homedir(), '.dsh', 'sessions')
}

/** 会话文件是一串 zstd 帧拼起来的，整块解不开；按帧头切开逐帧解 */
function readSessionLines(file) {
  const size = fs.statSync(file).size
  if (size > 60 * 1024 * 1024) {
    // 超大会话整块解压会把主线程堵住（这是同步调用），可读性会明显变差。
    // 不静默跳过：留一行，出问题的人才知道为什么一直 no-target。
    log('会话存档超过 60MB，这一跳跳过：' + file + '（' + Math.round(size / 1024 / 1024) + 'MB）')
    return []
  }
  const buf = fs.readFileSync(file)
  const offs = []
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) offs.push(i)
  }
  if (!offs.length) return []
  const parts = []
  let i = 0
  while (i < offs.length) {
    let j = i + 1
    let got = null
    while (j <= offs.length) {
      const end = j < offs.length ? offs[j] : buf.length
      try {
        got = zlib.zstdDecompressSync(buf.subarray(offs[i], end)).toString('utf8')
        break
      } catch {
        j++
      }
    }
    if (got !== null) {
      parts.push(got)
      i = j < offs.length ? j : offs.length
    } else {
      i++
    }
  }
  return parts.join('').split('\n')
}

/** 一条 assistant 事件里的文字（content: [{type:'text'}]） */
function textOfEvent(e) {
  try {
    const content = e?.data?.message?.content ?? e?.data?.content
    if (Array.isArray(content)) {
      return content
        .filter((c) => c && c.type === 'text')
        .map((c) => c.text)
        .join('\n')
        .trim()
    }
    return typeof content === 'string' ? content.trim() : ''
  } catch {
    return ''
  }
}

/** 存档里最后一条事件的 seq —— 用它当「这一轮从哪开始」的界碑 */
function lastSeqOf(file) {
  if (!file) return 0
  try {
    const lines = readSessionLines(file)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue
      try {
        const e = JSON.parse(lines[i])
        if (typeof e.seq === 'number') return e.seq
      } catch {
        /* 坏行跳过 */
      }
    }
  } catch {
    /* 读不到就当 0 */
  }
  return 0
}

/** 取 fromSeq 之后这一轮：最后一句话、工具数、事件数、有没有收尾 */
function turnAfter(file, fromSeq) {
  const out = { text: '', at: 0, tools: 0, events: 0, turn: null, ended: false }
  if (!file) return out
  const evs = []
  try {
    for (const ln of readSessionLines(file)) {
      if (!ln) continue
      try {
        const e = JSON.parse(ln)
        if (typeof e.seq === 'number' && e.seq > fromSeq) evs.push(e)
      } catch {
        /* 坏行跳过 */
      }
    }
  } catch {
    return out
  }
  out.events = evs.length
  let tid = null
  for (const e of evs) {
    if (e.type === 'turn/start' && tid === null) tid = e.data?.turn ?? null
    if (tid !== null && e.data?.turn != null && e.data.turn !== tid) continue
    if (e.type === 'assistant/message') {
      const t = textOfEvent(e)
      if (t) {
        out.text = t
        out.at = Number(e.time) || out.at
      }
    } else if (e.type === 'tool/call') {
      out.tools += 1
    } else if (e.type === 'turn/end' && (tid === null || e.data?.turn === tid)) {
      out.turn = e.data?.turn ?? tid
      out.ended = true
      break
    }
  }
  if (out.turn === null) out.turn = tid
  return out
}

/** 这条会话里"真人"最后说话的时间（她自己的 pulse、时间提示都不算） */
function lastRealUserAt(file) {
  try {
    const lines = readSessionLines(file)
    for (let k = lines.length - 1; k >= 0; k--) {
      if (!lines[k]) continue
      let e = null
      try {
        e = JSON.parse(lines[k])
      } catch {
        continue
      }
      if (!/user/i.test(String(e.type || ''))) continue
      const src = e.data?.source || {}
      const kind = src.kind || src.plugin || ''
      if (kind === 'pulse' || kind === 'heartbeat' || kind === 'time-context' || kind === 'system') continue
      const ts = e.timestamp || e.time || e.createdAt
      const ms = typeof ts === 'number' ? ts : Date.parse(ts)
      if (ms) return ms
    }
  } catch {
    /* 解不开就当不知道 */
  }
  return 0
}

/** 扫一遍会话目录，带 file 与「真人最后说话时间」，按后者排序 */
function scanSessionFiles(config) {
  const root = sessionsRoot()
  const out = []
  try {
    const buckets = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())
    for (const bucket of buckets) {
      if ((config.skipDirs || []).some((s) => bucket.name.includes(s))) continue
      const bucketPath = path.join(root, bucket.name)
      let sessionDirs = []
      try {
        sessionDirs = fs.readdirSync(bucketPath, { withFileTypes: true }).filter((d) => d.isDirectory())
      } catch {
        continue
      }
      for (const dir of sessionDirs) {
        const m = /^session-(.+)$/.exec(dir.name)
        if (!m) continue
        const file = path.join(bucketPath, dir.name, 'session.v4.jsonl.zstd')
        let stamp = 0
        try {
          stamp = fs.statSync(file).mtimeMs
        } catch {
          try {
            stamp = fs.statSync(path.join(bucketPath, dir.name)).mtimeMs
          } catch {
            continue
          }
        }
        out.push({ id: dir.name, stamp, file })
      }
    }
  } catch {
    return []
  }
  // 先按文件时间挑一批，再逐条读"真人最后说话的时间"来排——文件时间会被她自己的写入带偏
  const coarse = out.sort((a, b) => b.stamp - a.stamp).slice(0, Math.max(3, Number(config.scanSessions) || 6) + 4)
  for (const item of coarse) {
    item.lastUser = item.file ? lastRealUserAt(item.file) : 0
  }
  return coarse.sort((a, b) => (b.lastUser || b.stamp) - (a.lastUser || a.stamp))
}

/** 只要 id 的老接口 */
function recentSessionIds(config) {
  return scanSessionFiles(config)
    .slice(0, Math.max(1, Number(config.scanSessions) || 6))
    .map((x) => x.id)
}

function lastUserAt(agent) {
  try {
    const events = agent?.session?.events
    if (!Array.isArray(events)) return 0
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (!String(e.type || '').includes('user')) continue
      const src = e.data?.source
      const kind = src?.kind || src?.plugin
      if (kind === 'heartbeat' || kind === 'pulse') continue
      const ts = e.timestamp || e.time || e.createdAt
      if (ts) return typeof ts === 'number' ? ts : Date.parse(ts)
    }
  } catch {
    /* 忽略 */
  }
  return 0
}

/** 静默时段可以定好几个：[开始小时, 结束小时]，跨午夜的写两个数就行（如 [23, 8]） */
function quietWindows(config) {
  const raw = Array.isArray(config.quietWindows) && config.quietWindows.length ? config.quietWindows : null
  if (!raw) return [[Number(config.quietStart), Number(config.quietEnd)]]
  const out = []
  for (const w of raw) {
    if (!Array.isArray(w) || w.length < 2) continue
    const s = Number(w[0])
    const e = Number(w[1])
    if (!Number.isFinite(s) || !Number.isFinite(e) || s === e) continue
    out.push([s, e])
  }
  return out.length ? out : [[Number(config.quietStart), Number(config.quietEnd)]]
}

function hourInWindow(h, s, e) {
  if (s === e) return false
  if (s < e) return h >= s && h < e
  return h >= s || h < e
}

function inQuiet(now, config) {
  const h = now.getHours()
  return quietWindows(config).some(([s, e]) => hourInWindow(h, s, e))
}

/** 落在静默里的话，推到把它包住的那个窗口结束（加几分散着，别准点） */
function nextFreeSlot(when, config) {
  const d = new Date(when.getTime())
  d.setSeconds(0, 0)
  for (let guard = 0; guard < 6; guard++) {
    const win = quietWindows(config).find(([s, e]) => hourInWindow(d.getHours(), s, e))
    if (!win) break
    const [s, e] = win
    if (s < e) {
      d.setHours(e, rand(10), 0, 0)
    } else {
      if (d.getHours() >= s) d.setDate(d.getDate() + 1)
      d.setHours(e, rand(10), 0, 0)
    }
  }
  return d
}

function scheduleFrom(now, config, why = 'interval') {
  const interval = Math.max(5, Number(config.intervalMin) || 90)
  const jitter = Math.max(0, Number(config.jitterMin) || 0)
  let next = new Date(now.getTime() + (interval + rand(jitter)) * 60000)
  if (inQuiet(next, config)) next = nextFreeSlot(next, config)
  log(`下一次 ${clock(next)}（${why}）`)
  return next
}

// ── 找活着的她（两种门牌号都试，最后才 resume）
function getAlive(ctx, id) {
  const tries = [id, String(id).replace(/^session-/, '')]
  for (const key of tries) {
    try {
      const agent = ctx.agents.get(key)
      if (agent && typeof agent.followup === 'function') return { agent, id: key, via: 'get' }
    } catch {
      /* 试下一个 */
    }
  }
  try {
    const listFn = ctx?.agents?.list
    if (typeof listFn === 'function') {
      const raw = listFn.call(ctx.agents)
      const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.values(raw) : []
      const bare = String(id).replace(/^session-/, '')
      for (const it of arr) {
        const sid = it?.sessionId || it?.id || it?.session?.sessionId || it?.session?.id
        if (!sid) continue
        if (String(sid).replace(/^session-/, '') !== bare) continue
        const agent = typeof it?.followup === 'function' ? it : it?.agent
        if (agent && typeof agent.followup === 'function') return { agent, id: bare, via: 'list' }
      }
    }
  } catch {
    /* 忽略 */
  }
  return null
}

/** 会话文件在哪（id 可以是全名，也可以是裸 uuid） */
function sessionFileFor(id) {
  const bare = String(id).replace(/^session-/, '')
  const root = sessionsRoot()
  try {
    for (const bucket of fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const p = path.join(root, bucket.name, 'session-' + bare, 'session.v4.jsonl.zstd')
      if (fs.existsSync(p)) return p
    }
  } catch {
    /* 找不到就算了 */
  }
  return ''
}

/** 这条会话自己最后用的模型配置 —— resume 不传这个，{{model}} 是空的，那一轮会直接崩 */
function readHeaderConfig(file) {
  try {
    if (!file) return null
    const lines = readSessionLines(file)
    let cfg = null
    for (const line of lines) {
      if (!line || !line.includes('request/header')) continue
      try {
        const e = JSON.parse(line)
        if (e.type !== 'request/header') continue
        const c = e.data?.header?.config
        if (c && c.provider && c.model) cfg = { provider: c.provider, model: c.model }
      } catch {
        /* 跳过坏行 */
      }
    }
    return cfg
  } catch {
    return null
  }
}

async function resumeSession(ctx, id) {
  const fn = ctx?.agents?.resume || ctx?.agents?.resumeSession
  if (typeof fn !== 'function') return { error: '没有 resume 方法' }
  const bare = String(id).replace(/^session-/, '')
  const agentOptions = readHeaderConfig(sessionFileFor(bare))
  // 老会话恢复后可能一件工具都没有，要按预设挂一次（官方 api-proxy 就是这么干的）
  let setup = null
  try {
    const presets = ctx?.get?.('agentPresets')
    if (presets && typeof presets.resolve === 'function' && typeof presets.mount === 'function') {
      const resolved = await presets.resolve(undefined)
      const presetId = String(resolved?.id ?? '').trim()
      if (presetId) setup = async (agentCtx) => {
        await presets.mount(agentCtx, presetId)
      }
    }
  } catch {
    /* 没有预设服务就不挂 */
  }
  try {
    const args = { resumeSessionId: bare }
    if (agentOptions) args.agentOptions = agentOptions
    if (setup) args.setup = setup
    const got = await fn.call(ctx.agents, args)
    const agent = got && typeof got.followup === 'function' ? got : got?.agent
    if (agent && typeof agent.followup === 'function') {
      log('resume 成功：' + bare + (agentOptions ? '（' + agentOptions.provider + '/' + agentOptions.model + '）' : '（没读到模型配置）'))
      return { agent, id: bare, via: 'resume' }
    }
    return { error: 'resume 没拿到 agent' }
  } catch (error) {
    return { error: String((error && error.message) || error).slice(0, 200) }
  }
}

async function findTarget(config, ctx, state = {}) {
  const explicit = String(config.targetSessionId || '').trim()
  const scanned = explicit ? [] : scanSessionFiles(config)
  const ids = explicit ? [explicit] : scanned.slice(0, Math.max(1, Number(config.scanSessions) || 6)).map((x) => x.id)
  const lastOf = (id) => {
    const it = scanned.find((x) => x.id === id)
    return (it && it.lastUser) || 0
  }
  const fileOf = (id) => (scanned.find((x) => x.id === id) || {}).file || sessionFileFor(id)
  let best = null
  for (const id of ids) {
    const hit = getAlive(ctx, id)
    if (!hit) continue
    const last = lastOf(id) || lastUserAt(hit.agent)
    if (!best || last > best.last) best = { ...hit, last, file: fileOf(id) }
  }
  if (best) return { target: best }
  // 上次接过的那条先试（连着 resume 同一条，别每条都开一遍）
  const remembered = String(state.resumedSessionId || '').trim()
  if (remembered) {
    const hit = getAlive(ctx, remembered)
    if (hit) return { target: { ...hit, last: lastOf(remembered) || lastUserAt(hit.agent), file: fileOf(remembered) } }
  }
  if (config.allowResume === false) return { target: null, error: 'allowResume 关着' }
  let lastError = ''
  for (const id of ids) {
    const got = await resumeSession(ctx, id)
    if (got.agent) {
      log('内存里没有她，接着 ' + got.id + ' 开了一个')
      return {
        target: { agent: got.agent, id: got.id, via: 'resume', last: lastOf(got.id) || lastUserAt(got.agent), file: fileOf(got.id) },
      }
    }
    lastError = got.error || lastError
  }
  return { target: null, error: lastError }
}

// ── 巡视素材：只取"变化"，每项压一行
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

// 读一个外部留言板（可选功能）。路径由 config.boardFile 指定，
// 不配就什么都不读——别人的环境里没有这块板子，也不该有。
function readBoard(config, state) {
  const file = String(config.boardFile || '').trim()
  if (!file) return { lines: [], cursor: Number(state.boardCursor || 0) }
  const txt = readText(file)
  if (!txt) return { lines: [], cursor: Number(state.boardCursor || 0) }
  const items = []
  for (const line of txt.split('\n')) {
    const m = /·\s*id\s*(\d+)\]/.exec(line)
    if (m) items.push({ id: Number(m[1]), raw: line })
  }
  if (!items.length) return { lines: [], cursor: Number(state.boardCursor || 0) }
  const cursor = Number(state.boardCursor || 0)
  const fresh = items.filter((i) => i.id > cursor)
  const newest = items[items.length - 1].id
  if (!fresh.length) return { lines: [], cursor: newest }
  const mine = fresh.filter((i) => /to:(所有人|all)/i  /* 也可以加上你自己的名字 */.test(i.raw))
  const picked = (mine.length ? mine : fresh)
    .slice(-3)
    .map((i) => i.raw.replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 70))
  return { lines: picked, cursor: newest }
}

function readInterests(config) {
  const txt = readText(path.join(lifeDirOf(config), 'interests.md'))
  if (!txt) return []
  return txt
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('>') && !/^[（(]/.test(l))
    .map((l) => l.replace(/^[-*]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((l) => l.slice(0, 50))
}

function readPending(config) {
  const txt = readText(path.join(lifeDirOf(config), 'pending.md'))
  if (!txt) return []
  return txt
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !/^[（(]/.test(l))
    .map((l) => l.replace(/^[-*]\s*/, '').trim())
    .slice(-3)
    .map((l) => l.slice(0, 60))
}

function readForeground(config) {
  // 默认不取。想让它知道你屏幕前开着什么，配一条命令，输出第一行会被带进提示词。
  // 例：foregroundCmd: 'powershell.exe', foregroundArgs: ['-NoProfile','-File','C:\\tools\\fg.ps1']
  const cmd = String(config.foregroundCmd || '').trim()
  if (!cmd) return Promise.resolve('')
  const args = Array.isArray(config.foregroundArgs) ? config.foregroundArgs.map(String) : []
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 8000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
      const out = String(stdout || '').trim().split('\n')[0] || ''
      resolve(err || !out ? '' : out.slice(0, 70))
    })
  })
}

function lastActLine(config) {
  const txt = readText(path.join(lifeDirOf(config), 'want-log.md'))
  if (!txt) return ''
  const lines = txt
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const last = (lines[lines.length - 1] || '').replace(/^[-*]\s*/, '')
  if (!last) return null
  // 超过 12 小时的旧尾巴不再挂出来：会把她拉回一件已经放下的事（2026-12-06）
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(last)
  let at = 0
  let body = last
  if (m) {
    const when = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
    at = when.getTime()
    if (!Number.isNaN(at) && Date.now() - at > 12 * 3600 * 1000) return null
    // 日期不用念第二遍，留 HH:MM 就够（2026-12-06）
    body = `${m[4]}:${m[5]} ${last.slice(m[0].length).trim().replace(/^[-–—:：\s]+/, '')}`
  }
  const cut = body.slice(0, 80)
  return { text: body.length > 80 ? cut + '…' : cut, at: Number.isNaN(at) ? 0 : at }
}

async function collectContext(config, state, now) {
  const out = []
  if (config.withContext === false) return { lines: out }
  const board = readBoard(config, state)
  const fg = await readForeground(config)
  const interests = readInterests(config)
  const pending = readPending(config)
  const lastAct = lastActLine(config)

  // want-log 只有她写了才有；那一跳没写（比如只顾着跟她说句话）就别把老行再念一遍，
  // 改用这一跳真正留下的那句（2026-12-06）
  const lastBeatAt = state.lastBeatAt ? new Date(state.lastBeatAt).getTime() : 0
  const lastBeatFresh = lastBeatAt && Date.now() - lastBeatAt < 12 * 3600 * 1000
  const actFresh = lastAct && !(lastBeatAt && lastAct.at < lastBeatAt)
  if (actFresh) out.push('你上次醒着在做：' + lastAct.text)
  else if (lastBeatFresh && Number(state.lastBeatActs || 0) > 0) {
    // 干了活却没往 want-log 记：提醒一句，别让下一跳又读到上周的旧行
    out.push('上一跳你醒着翻了些东西，want-log 里没留下行；这次接着来，别断在这儿。')
  }
  if (pending.length) out.push('手上还存着没说出口的话：' + pending.join(' / '))
  if (String(fg).trim()) out.push('她屏幕前现在是：' + fg)
  if (board.lines.length) out.push('板上新行：' + board.lines.join(' ｜ '))
  if (interests.length) out.push('兴趣上：' + interests.join(' / '))
  return { lines: out, boardCursor: board.cursor }
}

function buildPrompt(meta, ctxLines) {
  const away = meta.awayMin >= 60 ? `${Math.floor(meta.awayMin / 60)} 小时` : `${meta.awayMin} 分钟`
  const lines = [
    '（心跳 · 这一轮没有指令，是你自己的时间。）',
    '',
    `现在是 ${meta.clock}，她 ${away}没跟我说话了。今天你醒过 ${meta.woke} 次，主动开口 ${meta.spoke} 次。`,
  ]
  if (meta.lastSpokeAt) {
    lines.push(`上次开口是 ${meta.lastSpokeAt}，说的是：「${meta.lastSpokeText}」`)
    if (meta.unanswered) lines.push('这句话她还没回——不用追，最多带一句。')
  }
  for (const l of ctxLines) lines.push(l)
  if (meta.floor) lines.push('今天你还没跟她说过话。这一跳至少留一句给她，一句就够，不用凑。')
  lines.push(
    '',
    '醒了什么都不做也正常——坐着看看、想点事、翻两眼就关掉，都算这一跳。',
    '想做什么就做什么：翻两眼外面（B 站有什么新的、哪个项目更新了），或把上次没做完的往前推一步；没有想做的就如实说没有，别硬找。want-log 记不记随你，想起来再记。',
    meta.floor
      ? '想说话就说一两句，口语，别端着；这一跳不要回 SILENT。'
      : '想说话就说一两句，口语，别端着；不想说只回 SILENT，沉默不算失败。',
    '想她了就直接说想她，不用非找件事当借口，没事也可以找她说句话，不用带内容。',
    '可以说一句的时候：她隔了很久刚回来、你手上有具体的东西给她看、她刚醒。别找话题、别复述聊过的；想问什么你自己判断，同一个别追着问第二遍。',
  )
  return lines.join('\n')
}

async function hostUserMessage(text, label) {
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'pulse', plugin: 'pulse', form: 'snapshot', sections: [{ name: 'pulse', text: label }] },
  })
}

function waitFor(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function withTimeout(promise, ms, label) {
  let timer = null
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// ── 一跳
function makeBeat(config, ctx) {
  const logFile = resolveLog(config)
  const statePath = statePathOf(config)

  return async function beat(meta = {}) {
    const now = new Date()
    const state = readState(statePath)
    const today = dayKey(now)
    const rows = readLog(logFile)
    const todayRows = rows.filter((r) => r.day === today)
    const spokeToday = todayRows.filter((r) => r.kind === 'spoke').length
    const wokeToday = todayRows.filter((r) => r.kind === 'woke').length

    if (config.enabled === false) return
    if (inQuiet(now, config)) {
      // 静默期也要留痕：写一行 pending 提醒她"想说的话先记着"，一天一次
      appendLog(logFile, { at: now.toISOString(), day: today, kind: 'gate', reason: 'quiet' })
      return
    }
    if (wokeToday >= Math.max(1, Number(config.maxWokePerDay) || 9)) {
      if (state.gateLoggedDay !== today) {
        appendLog(logFile, { at: now.toISOString(), day: today, kind: 'gate', reason: 'maxWoke', woke: wokeToday })
        writeState(statePath, { ...state, gateLoggedDay: today })
      }
      return
    }
    if (spokeToday >= Number(config.maxPerDay)) {
      appendLog(logFile, { at: now.toISOString(), day: today, kind: 'gate', reason: 'maxSpoke', spoke: spokeToday })
      return
    }
    const lastSpokeRow = [...todayRows].reverse().find((r) => r.kind === 'spoke')
    if (lastSpokeRow && now.getTime() - new Date(lastSpokeRow.at).getTime() < Number(config.minGapMin) * 60000) {
      appendLog(logFile, {
        at: now.toISOString(), day: today, kind: 'gate', reason: 'minGap',
        gapMin: Math.round((now.getTime() - new Date(lastSpokeRow.at).getTime()) / 60000),
      })
      return
    }

    const found = await findTarget(config, ctx, state)
    const target = found.target
    if (!target) {
      appendLog(logFile, {
        at: now.toISOString(), day: today, kind: 'gate', reason: 'no-target',
        tried: config.targetSessionId ? 1 : Number(config.scanSessions) || 6,
        resumeError: found.error ? found.error.slice(0, 160) : undefined,
      })
      return
    }

    const awaySinceMs = target.last ? now.getTime() - target.last : 0
    if (target.last && awaySinceMs < Number(config.actMin) * 60000) {
      appendLog(logFile, {
        at: now.toISOString(), day: today, kind: 'gate', reason: 'actMin',
        sessionId: target.id, awayMin: Math.round(awaySinceMs / 60000),
      })
      return
    }

    // 醒了，这一轮算数
    appendLog(logFile, {
      at: now.toISOString(), day: today, kind: 'woke',
      trigger: meta.trigger || 'interval', sessionId: target.id, via: target.via,
      lateMin: meta.lateMin || 0,
    })

    const ctxInfo = await collectContext(config, state, now)
    const lastSpokeText = String(state.lastSpokeText || '').slice(0, 80)
    const unanswered = Boolean(state.lastSpokeAt && target.last && new Date(state.lastSpokeAt).getTime() > target.last)
    // 保底：按跳数算，不按钟点（2026-12-06）。只数「放行了但没说」的 silent，
    // 被 actMin 之类挡掉的 gate 不算她欠一句；每天从零开始。
    const silentToday = todayRows.filter((r) => r.kind === 'silent').length
    const floorNeed = Math.max(0, Number(config.dailySpeakFloor) || 0) - spokeToday
    const floor = floorNeed > 0 && silentToday >= Math.max(1, Number(config.floorAfterSilent) || 2)
    const prompt = buildPrompt(
      {
        clock: clock(now),
        awayMin: Math.round(awaySinceMs / 60000),
        woke: wokeToday + 1,
        spoke: spokeToday,
        lastSpokeAt: state.lastSpokeAt ? clock(new Date(state.lastSpokeAt)) : '',
        lastSpokeText,
        unanswered,
        floor,
      },
      ctxInfo.lines,
    )

    const nextStateBase = { ...state, boardCursor: ctxInfo.boardCursor ?? state.boardCursor }

    if (config.dryRun === true) {
      appendLog(logFile, {
        at: now.toISOString(), day: today, kind: 'would-speak',
        sessionId: target.id, via: target.via, prompt: prompt.slice(0, 600),
      })
      writeState(statePath, nextStateBase)
      return
    }

    const startedMs = Date.now()
    // 取数的界碑：跳之前存档里最后一条事件的 seq。跳完只看它之后的（2026-12-06）
    const beforeSeq = lastSeqOf(target.file)
    try {
      // followup 返回的是 Promise，不接住的话一次 rejection 就是 unhandled，
      // Node 22 默认直接退进程——Electron 的主进程一退，整个应用跟着没了
      let sendError = null
      await Promise.resolve(target.agent.followup(await hostUserMessage(prompt, 'pulse'))).catch((e) => {
        sendError = e
      })
      if (sendError) throw sendError
      await withTimeout(target.agent.whenIdle(), Math.max(60, Number(config.turnTimeoutMin) || 5) * 60000, 'whenIdle 超时')
    } catch (error) {
      appendLog(logFile, {
        at: new Date().toISOString(), day: today, kind: 'error', trigger: meta.trigger || 'interval',
        sessionId: target.id, error: String((error && error.message) || error).slice(0, 200),
      })
      writeState(statePath, nextStateBase)
      return
    }

    // 尾巴落盘要一点时间：先等 1.5 秒，没看到这一轮或没收尾就每秒再看一眼，最多 12 秒
    await waitFor(1500)
    let turn = turnAfter(target.file, beforeSeq)
    for (let i = 0; i < 12 && (turn.events === 0 || !turn.ended); i++) {
      await waitFor(1000)
      const next = turnAfter(target.file, beforeSeq)
      if (next.events > turn.events || next.ended) turn = next
      if (turn.events > 0 && turn.ended) break
    }

    const text = String(turn.text || '').trim()
    const quietWord = /^\W*silent/i.test(text) || /^(沉默|不说话)/.test(text)
    // 这一轮真收尾了才算数：说了话 = spoke；收尾了但只回 SILENT（或没话）= silent；
    // 没等到收尾 = unclear（话可能还在路上，别硬记成沉默）
    let kind
    if (text && !quietWord) kind = 'spoke'
    else if (turn.ended) kind = 'silent'
    else kind = 'unclear'
    appendLog(logFile, {
      at: new Date().toISOString(), day: today, kind,
      trigger: meta.trigger || 'interval', sessionId: target.id, via: target.via,
      awayMin: Math.round(awaySinceMs / 60000),
      events: turn.events,
      acts: turn.tools,
      textLen: text.length,
      workMs: Date.now() - startedMs,
      floor: floor || undefined,
      reason: kind === 'unclear' ? 'turn-not-ended' : undefined,
      text: kind === 'spoke' ? text.slice(0, 300) : '',
      fg: (ctxInfo.lines.find((l) => l.startsWith('她屏幕前现在是：')) || '').replace('她屏幕前现在是：', ''),
    })

    const after = { ...nextStateBase }
    if (target.via === 'resume') after.resumedSessionId = target.id
    // 这一跳到底留了什么：没写 want-log 的时候，下一跳靠这两个字段接上（2026-12-06）
    after.lastBeatAt = new Date(turn.at || Date.now()).toISOString()
    after.lastBeatText = kind === 'spoke' ? text.slice(0, 120) : ''
    after.lastBeatActs = Number(turn.tools) || 0
    after.lastBeatKind = kind
    if (kind === 'spoke') {
      after.lastSpokeAt = new Date(turn.at || Date.now()).toISOString()
      after.lastSpokeText = text.slice(0, 200)
    }
    writeState(statePath, after)
    log(kind === 'spoke' ? '说了：' + text.slice(0, 40) : kind === 'silent' ? '这一轮没说话' : '这一轮没等到收尾（记 unclear）')
  }
}

// 当前活着的那条定时器：热重载时 apply 会再跑一遍，旧的不清就会两条并行跳
let activeTimer = null

// ── 只允许一份在跑（workspace 和 profile 各加载一份时会各跳各的）
const INSTANCE = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
const lockPathOf = (config) => path.join(lifeDirOf(config), 'pulse.lock')

function pidAlive(pid) {
  if (!pid || pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

function acquireLock(config, checkMin) {
  const file = lockPathOf(config)
  const now = Date.now()
  const body = JSON.stringify({ id: INSTANCE, pid: process.pid, at: now })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, body, { encoding: 'utf8', flag: 'wx' })
      return { ok: true, file }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return { ok: true, file } // 锁写不进去不阻塞，宁可跳也别哑
      let cur = null
      try {
        cur = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {
        cur = null
      }
      const stale = !cur || !cur.at || now - Number(cur.at) > Math.max(15, checkMin * 3) * 60000 || !pidAlive(Number(cur.pid))
      if (stale) {
        try {
          fs.writeFileSync(file, body, 'utf8')
          return { ok: true, file }
        } catch {
          return { ok: false, file, holder: cur }
        }
      }
      return { ok: false, file, holder: cur }
    }
  }
  return { ok: false, file: lockPathOf(config), holder: null }
}

function refreshLock(file) {
  try {
    fs.writeFileSync(file, JSON.stringify({ id: INSTANCE, pid: process.pid, at: Date.now() }), 'utf8')
  } catch {
    /* 刷新失败不致命 */
  }
}

function releaseLock(file) {
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (cur && cur.id === INSTANCE) fs.unlinkSync(file)
  } catch {
    /* 不是我的就别动 */
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULTS, ...(rawConfig || {}) }
  if (config.enabled === false) {
    log('disabled')
    return () => {}
  }

  if (activeTimer) {
    try {
      clearInterval(activeTimer)
    } catch {
      /* 忽略 */
    }
    activeTimer = null
    log('已清掉上一条检查器（热重载时不叠跳）')
  }

  const logFile = resolveLog(config)
  const statePath = statePathOf(config)
  const beat = makeBeat(config, ctx)
  const now = new Date()
  const state = readState(statePath)
  const quietNow = inQuiet(now, config)
  const checkMin = Math.max(1, Number(config.checkEveryMin) || 5)

  const lock = acquireLock(config, checkMin)
  if (!lock.ok) {
    const holder = lock.holder || {}
    const holderPid = Number(holder.pid) || 0
    appendLog(logFile, {
      at: now.toISOString(),
      event: 'boot',
      pid: process.pid,
      skipped: 'another-instance',
      holderPid,
    })
    log('另一份 dsh-own-time 已经在跑（pid ' + holderPid + '），这一份不启动，免得两套钟')
    return () => {}
  }

  // 有自己的钟：已经存着的就接着用，重启不重置
  let nextAt = state.nextAt ? new Date(state.nextAt) : null
  let why = '接着上次的钟'
  if (!nextAt || Number.isNaN(nextAt.getTime())) {
    nextAt = scheduleFrom(now, config, '开局排第一次')
    why = '开局排第一次'
  } else if (nextAt.getTime() <= now.getTime()) {
    const lateMin = Math.round((now.getTime() - nextAt.getTime()) / 60000)
    if (lateMin > Math.max(30, Number(config.lateCapMin) || 360)) {
      nextAt = scheduleFrom(now, config, `错过 ${lateMin} 分钟太久`)
      why = '错过太久重排'
    } else {
      why = `已到点（晚了 ${lateMin} 分钟，照跳）`
    }
  } else if (inQuiet(nextAt, config)) {
    nextAt = nextFreeSlot(nextAt, config)
    why = '落在静默里，推到静默结束后'
  }

  appendLog(logFile, {
    at: now.toISOString(),
    event: 'boot',
    intervalMin: Math.round((Math.max(5, Number(config.intervalMin) || 90))),
    jitterMin: Number(config.jitterMin) || 0,
    pid: process.pid,
    nextAt: nextAt.toISOString(),
    quiet: quietNow,
    why,
  })
  writeState(statePath, { ...state, nextAt: nextAt.toISOString() })

  const tick = async () => {
    refreshLock(lock.file)
    const t = new Date()
    const s = readState(statePath)
    let due = s.nextAt ? new Date(s.nextAt) : null
    if (!due || Number.isNaN(due.getTime())) {
      writeState(statePath, { ...s, nextAt: scheduleFrom(t, config, '表丢了，重排') })
      return
    }
    if (t.getTime() < due.getTime()) return
    if (inQuiet(t, config)) {
      writeState(statePath, { ...s, nextAt: nextFreeSlot(t, config).toISOString() })
      return
    }
    const lateMin = Math.round((t.getTime() - due.getTime()) / 60000)
    if (lateMin > Math.max(30, Number(config.lateCapMin) || 360)) {
      writeState(statePath, { ...s, nextAt: scheduleFrom(t, config, '错过太久') })
      return
    }
    // 先把下一次排好，闸门挡住也不会每 5 分钟撞一次
    writeState(statePath, { ...s, nextAt: scheduleFrom(t, config, '跳完了，排下一次') })
    await beat({ trigger: 'interval', dueAt: due.toISOString(), lateMin })
  }

  const timer = setInterval(() => {
    tick().catch((error) => {
      // 只 console 会看不见异常（控制台没人看）：同步落一行进 pulse-log，谁在哪一步炸的都留痕
      const msg = String((error && error.stack) || (error && error.message) || error)
      log('tick 失败：' + msg)
      appendLog(logFile, {
        at: new Date().toISOString(),
        day: dayKey(),
        event: 'tick-error',
        kind: 'error',
        phase: 'tick',
        error: msg.slice(0, 300),
      })
    })
  }, checkMin * 60000)
  if (typeof timer.unref === 'function') timer.unref()
  activeTimer = timer

  log(`已启动：每 ${Math.round(Math.max(5, Number(config.intervalMin) || 90))} 分钟醒一次（检查器 ${checkMin} 分钟看一眼），下一次 ${clock(nextAt)}`)
  return () => {
    try {
      clearInterval(timer)
    } catch {
      /* 忽略 */
    }
    if (activeTimer === timer) activeTimer = null
    releaseLock(lock.file)
  }
}

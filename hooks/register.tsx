import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AgentRow, Handoff, ModelStat } from '../types'
import { crab, CRAB_CSS } from './crabs'
// Token share per chat across every Claude Code session on this machine, read from
// the transcripts under ~/.claude/projects. Each file is read once, then only what is
// appended to it. A turn is weighed by its estimated price, so an Opus turn counts more
// than a Haiku one, roughly as the plan limits do.

type Slice = { id: string; title: string; share: number; cost: number }

// Model family of a turn: h(aiku), s(onnet), o(pus), f(able), ? (unknown).
type Fam = 'h' | 's' | 'o' | 'f' | '?'
// When, its estimated cost, the model family, and what it would have cost on Opus.
type Entry = [at: number, weight: number, fam: Fam, opus: number]
const famOf = (model: string): Fam => {
  const s = model.toLowerCase()
  return /fable|mythos/.test(s) ? 'f' : /opus/.test(s) ? 'o' : /sonnet/.test(s) ? 's' : /haiku/.test(s) ? 'h' : '?'
}
type FileState = { size: number; offset: number; entries: Entry[]; seen: Set<string> }

const H5 = 5 * 3600e3
const D7 = 7 * 24 * 3600e3
const CHUNK = 4 * 1024 * 1024 - 1024
const files = new Map<string, FileState>()
const titles = new Map<string, string>()
const sidOf = new Map<string, string>()

const join = (...p: string[]): string => p.join('/').replace(/\\/g, '/').replace(/\/+/g, '/')

const projectsDir = (root: string): string => {
  const r = root.replace(/\\/g, '/')
  const i = r.toLowerCase().lastIndexOf('/.claude/')
  return join(i >= 0 ? r.slice(0, i) : r, '.claude', 'projects')
}

const ingest = (st: FileState, sid: string, text: string, weigh: (model: string, u: any) => number): void => {
  for (const line of text.split('\n')) {
    if (line.includes('"custom-title"')) {
      try {
        const o = JSON.parse(line)
        if (o.customTitle) titles.set(sid, String(o.customTitle))
      } catch {}
      continue
    }
    if (!line.includes('"usage"') || !line.includes('"assistant"')) continue
    try {
      const o = JSON.parse(line)
      const m = o.message
      if (!m?.usage || !o.timestamp) continue
      const key = m.id ?? o.uuid
      if (key && st.seen.has(key)) continue
      if (key) st.seen.add(key)
      const model = String(m.model ?? '')
      const w = weigh(model, m.usage)
      if (w > 0) st.entries.push([Date.parse(o.timestamp), w, famOf(model), weigh('claude-opus-5-5', m.usage)])
    } catch {}
  }
}

const readNew = async ($: any, path: string, sid: string, size: number, weigh: (model: string, u: any) => number): Promise<void> => {
  let st = files.get(path)
  if (!st || size < st.offset) st = { size: 0, offset: 0, entries: [], seen: new Set() }
  files.set(path, st)
  while (st.offset < size) {
    const length = Math.min(CHUNK, size - st.offset)
    const text: string = await $.fs.read(path, { offset: st.offset, length })
    const cut = text.lastIndexOf('\n')
    if (cut < 0) break
    const whole = text.slice(0, cut + 1)
    ingest(st, sid, whole, weigh)
    st.offset += new TextEncoder().encode(whole).length
  }
  st.size = size
  const old = Date.now() - D7
  if (st.entries.length && st.entries[0]![0] < old) st.entries = st.entries.filter(e => e[0] >= old)
}

let busy = false
const scan = async ($: any, weigh: (model: string, u: any) => number): Promise<void> => {
  if (busy) return
  busy = true
  try {
    const base = projectsDir($.plugin.root)
    const since = Date.now() - D7
    for (const proj of await $.fs.list(base)) {
      if (proj.kind !== 'dir') continue
      const dir = join(base, proj.name)
      let list: any[] = []
      try {
        list = await $.fs.list(dir)
      } catch {
        continue
      }
      for (const f of list) {
        if (f.kind !== 'file' || !f.name.endsWith('.jsonl') || f.mtimeMs < since) continue
        const sid = f.name.slice(0, -6)
        sidOf.set(sid, proj.name)
        try {
          await readNew($, join(dir, f.name), sid, f.size, weigh)
        } catch {}
        // helper agents' turns count toward the chat that started them
        const sub = join(dir, sid, 'subagents')
        try {
          for (const s of await $.fs.list(sub)) {
            if (s.kind === 'file' && s.name.endsWith('.jsonl') && s.mtimeMs >= since) await readNew($, join(sub, s.name), sid, s.size, weigh)
          }
        } catch {}
      }
    }
  } finally {
    busy = false
  }
}

const label = (sid: string): string => titles.get(sid) ?? `${(sidOf.get(sid) ?? '').replace(/^[A-Z]--/, '').replace(/-/g, ' ').trim() || 'chat'} · ${sid.slice(0, 6)}`

// Estimated cost per chat since `from` (helper agents' turns count toward the chat that started them).
const perChat = (from: number): Map<string, number> => {
  const per = new Map<string, number>()
  for (const [path, st] of files) {
    const sid = path.split('/').slice(-1)[0]!.replace(/\.jsonl$/, '')
    const owner = path.includes('/subagents/') ? path.split('/').slice(-3)[0]! : sid
    let sum = 0
    for (const [at, w] of st.entries) if (at >= from) sum += w
    if (sum > 0) per.set(owner, (per.get(owner) ?? 0) + sum)
  }
  return per
}

const shares = (from: number, top = 5): Slice[] => {
  const per = perChat(from)
  const total = [...per.values()].reduce((a, b) => a + b, 0)
  if (!total) return []
  const sorted = [...per.entries()].sort((a, b) => b[1] - a[1])
  const out: Slice[] = sorted.slice(0, top).map(([id, v]) => ({ id, title: label(id), share: v / total, cost: v }))
  const rest = sorted.slice(top).reduce((a, [, v]) => a + v, 0)
  if (rest > 0) out.push({ id: 'other', title: `${sorted.length - top} other chats`, share: rest / total, cost: rest })
  return out
}

const SPAN = { five_hour: H5, seven_day: D7 } as const

const USAGE_PANE = 'mission-control-usage'
const PIE = ['#D97757', '#378ADD', '#1D9E75', '#BA7517', '#7F77DD', '#888780']
type Limit = { percent?: number; resetsAt?: string }
const limitsOf = async ($: any): Promise<Record<string, Limit>> => {
  try {
    const { rateLimits } = await $.session.usage()
    return Object.fromEntries((rateLimits ?? []).map((r: any) => [r.kind, { percent: r.percentUsed, resetsAt: r.resetsAt }]))
  } catch {
    return {}
  }
}
const pct = (n?: number): string => (n === undefined ? '–' : `${Math.round(n)}%`)
// --- The usage pane, gamified: a window switch, a burn-rate gauge, a crab race
// of the chats and a row of badges. Everything is drawn from the scanner above.
type WinId = 'five_hour' | 'seven_day' | 'today'
const WINS: [WinId, string][] = [['five_hour', '5-hour'], ['seven_day', 'Weekly'], ['today', 'Today']]
const DAILY = 'mission-control/daily-max'
const BG = '#1f1f1f', TX = '#ececec', SUB = '#b4b4b0', DIM = '#8a8a86', GOLD = '#F5C542'
const GREEN = '#3FB97A', AMBER = '#E0A93B', RED = '#E5534B'

const pad2 = (n: number): string => String(n).padStart(2, '0')
const dayKey = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}
const midnight = (t: number): number => {
  const d = new Date(t)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
const hhmm = (t: number): string => {
  const d = new Date(t)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
const whenAt = (t: number, now: number): string =>
  dayKey(t) === dayKey(now) ? hhmm(t) : `${new Date(t).toLocaleDateString([], { weekday: 'short' })} ${hhmm(t)}`

const costSince = (from: number): number => {
  let s = 0
  for (const st of files.values()) for (const [at, w] of st.entries) if (at >= from) s += w
  return s
}
// Today's turns: how many, how many on Haiku, the cost, the Opus part, and the cost had all been Opus.
const dayStats = (from: number) => {
  let turns = 0, haiku = 0, cost = 0, opus = 0, allOpus = 0, sonnet = 0, night = 0, early = 0, helper = 0
  const chats = new Map<string, { cost: number; first: number; last: number }>()
  for (const [path, st] of files) {
    const sub = path.includes('/subagents/')
    const owner = sub ? path.split('/').slice(-3)[0] ?? path : (path.split('/').slice(-1)[0] ?? path).replace(/\.jsonl$/, '')
    for (const [at, w, fam, o] of st.entries ?? []) {
      if (!(at >= from)) continue
      turns++
      cost += w
      allOpus += o ?? w
      if (fam === 'h') haiku++
      if (fam === 'o') opus += w
      if (fam === 's') sonnet += w
      const hr = new Date(at).getHours()
      if (hr < 5) night++
      else if (hr < 7) early++
      if (sub) helper++
      const c = chats.get(owner) ?? { cost: 0, first: at, last: at }
      c.cost += w
      c.first = Math.min(c.first, at)
      c.last = Math.max(c.last, at)
      chats.set(owner, c)
    }
  }
  const list = [...chats.values()]
  const longest = list.reduce((m, c) => Math.max(m, c.last - c.first), 0)
  const topCost = list.reduce((m, c) => Math.max(m, c.cost), 0)
  return { turns, haiku, cost, opus, allOpus, sonnet, night, early, helper, chats: list.length, longest, topShare: cost ? topCost / cost : 0 }
}
// Days in a row (today back) whose highest 5-hour reading stayed under 100%. A day
// with no reading after the first one recorded counts as safe (Claude was not used).
const streakOf = (daily: Record<string, number>): number => {
  const keys = Object.keys(daily).sort()
  if (!keys.length) return 0
  const first = keys[0]!
  const d = new Date()
  d.setHours(12, 0, 0, 0)
  let n = 0
  for (let i = 0; i < 400; i++) {
    const key = dayKey(d.getTime())
    if (key < first || (daily[key] ?? 0) >= 100) break
    n++
    d.setDate(d.getDate() - 1)
  }
  return n
}
const zone = (t: number): string => (t < 0.4 ? GREEN : t < 0.6 ? AMBER : RED)
const pix = (x: number, y: number, rows: string[], map: Record<string, string>, s: number): string =>
  rows
    .flatMap((row, dy) => [...row].map((ch, dx) => (map[ch] ? `<rect x="${(x + dx * s).toFixed(1)}" y="${(y + dy * s).toFixed(1)}" width="${s}" height="${s}" fill="${map[ch]}"/>` : '')))
    .join('')

type Gauge = { title: string; value: number; max: number; maxLabel: string; big: string; line1: string; line2: string }
type Lane = { title: string; value: number; label: string; burn: number }
type UsageView = { gauge: Gauge; lanes: Lane[]; head: string }

// What the selected window shows: the gauge's reading and one lane per chat.
const usageView = (sel: WinId, lims: Record<string, Limit>, now: number): UsageView => {
  const hour = now - 3600e3
  const lastHour = perChat(hour)
  const lanesOf = (sl: Slice[], valueOf: (s: Slice) => number, labelOf: (v: number) => string): Lane[] => {
    const totalH = [...lastHour.values()].reduce((a, b) => a + b, 0)
    const topH = sl.filter(s => s.id !== 'other').reduce((a, s) => a + (lastHour.get(s.id) ?? 0), 0)
    return sl.map(s => {
      const v = valueOf(s)
      return { title: s.title, value: v, label: labelOf(v), burn: s.id === 'other' ? Math.max(0, totalH - topH) : lastHour.get(s.id) ?? 0 }
    })
  }
  if (sel === 'today') {
    const from = midnight(now)
    const spent = costSince(from)
    const hours = Math.max(1 / 6, (now - from) / 3600e3)
    const avg = spent / hours
    const recentFrom = Math.max(from, hour)
    const rate = costSince(recentFrom) / Math.max(1 / 6, (now - recentFrom) / 3600e3)
    const max = Math.max(2 * avg, 0.5)
    return {
      gauge: { title: 'BURN RATE · TODAY', value: rate, max, maxLabel: `${fmtCost(max)}/h`, big: `${fmtCost(rate)}/hour`, line1: `${fmtCost(spent)} spent today`, line2: `avg ${fmtCost(avg)}/h since midnight · no limit %` },
      lanes: lanesOf(shares(from), s => s.cost, fmtCost),
      head: 'CRAB RACE · COST TODAY',
    }
  }
  const span = SPAN[sel]
  const unitMs = sel === 'five_hour' ? 3600e3 : 86400e3
  const unit = sel === 'five_hour' ? 'hour' : 'day'
  const lim = lims[sel] ?? {}
  const p = lim.percent
  const reset = lim.resetsAt ? Date.parse(lim.resetsAt) : undefined
  const start = reset !== undefined && !Number.isNaN(reset) ? reset - span : now - span
  const avg = p === undefined ? 0 : p / Math.max(0.1, (now - start) / unitMs)
  // Recent rate: the share of the window's cost spent in the last hour (day), times the % used.
  const winCost = costSince(start)
  const recentFrom = Math.max(start, now - unitMs)
  const rate = p !== undefined && winCost > 0 ? (p * (costSince(recentFrom) / winCost)) / Math.max(0.1, (now - recentFrom) / unitMs) : avg
  const nom = 100 / (span / unitMs)
  const fmtR = (r: number): string => `${r < 10 ? r.toFixed(1) : Math.round(r)}%/${unit}`
  const safe = reset !== undefined && !Number.isNaN(reset)
  const line1 =
    p === undefined ? 'limit % not reported yet'
      : p >= 100 ? 'limit reached'
        : rate <= 0.01 ? 'idle · safe till reset'
          : (() => {
              const hit = now + ((100 - p) / rate) * unitMs
              return safe && hit >= reset! ? 'safe till reset' : `hits 100% at ${whenAt(hit, now)}`
            })()
  const name = sel === 'five_hour' ? '5-HOUR' : 'WEEKLY'
  return {
    gauge: {
      title: `BURN RATE · ${name} · ${pct(p)} USED`,
      value: rate,
      max: 2 * nom,
      maxLabel: fmtR(2 * nom),
      big: fmtR(rate),
      line1,
      line2: `${safe ? `resets ${whenAt(reset!, now)} · ` : ''}avg ${fmtR(avg)}`,
    },
    lanes: lanesOf(shares(start), s => (p === undefined ? s.share * 100 : p * s.share), v => `${v.toFixed(1)}%`),
    head: p === undefined ? `CRAB RACE · SHARE OF ${name} USE` : `CRAB RACE · PART OF ${name} LIMIT`,
  }
}

const MOTION = `<style>
.spark{animation:sk 1s steps(1) infinite}@keyframes sk{50%{opacity:.2}}
.ln .run .la,.ln .run .lb,.ln .run .bd{animation-duration:var(--d)}
.ln .run .lb{animation-delay:calc(var(--d) * -.5)}.ln .run .bd{animation-delay:calc(var(--d) * -.25)}
@media (prefers-reduced-motion: reduce){.spark{animation:none}}
</style>`
const f1 = (n: number): string => n.toFixed(1)
const frame = (W: number, h: number, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}">${CRAB_CSS}${MOTION}<rect width="${W}" height="${h}" rx="10" fill="${BG}"/>${body}</svg>`

// Speedometer: green/amber/red arcs, ticks, a needle, and the reading beside or below.
const gaugeSvg = (W: number, g: Gauge): { svg: string; h: number } => {
  const wide = W >= 560
  const R = Math.round(Math.max(58, Math.min(wide ? 84 : 92, W * 0.22)))
  const cx = wide ? 24 + R : W / 2
  const cy = 34 + R
  const h = wide ? cy + 28 : cy + 78
  const t = Math.max(0, Math.min(1, g.max > 0 ? g.value / g.max : 0))
  const P = (tt: number, r: number): [number, number] => {
    const a = Math.PI * (1 + tt)
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)]
  }
  const arc = (t0: number, t1: number, r: number, c: string, w: number, op = 1): string => {
    const [x0, y0] = P(t0, r), [x1, y1] = P(t1, r)
    return `<path d="M${f1(x0)},${f1(y0)} A${r},${r} 0 0 1 ${f1(x1)},${f1(y1)}" fill="none" stroke="${c}" stroke-width="${w}" stroke-opacity="${op}"/>`
  }
  const ticks = Array.from({ length: 11 }, (_, i) => {
    const [a, b] = P(i / 10, R - 9), [c, d] = P(i / 10, R - (i % 5 ? 14 : 19))
    return `<line x1="${f1(a)}" y1="${f1(b)}" x2="${f1(c)}" y2="${f1(d)}" stroke="#fff" stroke-opacity=".4" stroke-width="${i % 5 ? 1 : 1.8}"/>`
  }).join('')
  const c = zone(t)
  const a = Math.PI * (1 + t)
  const [nx, ny] = P(t, R - 16)
  const bx = Math.cos(a + Math.PI / 2) * 4, by = Math.sin(a + Math.PI / 2) * 4
  const needle = `<polygon points="${f1(cx + bx)},${f1(cy + by)} ${f1(nx)},${f1(ny)} ${f1(cx - bx)},${f1(cy - by)}" fill="#f2f1ee"/><circle cx="${f1(cx)}" cy="${cy}" r="7" fill="#2c2c2a" stroke="#f2f1ee" stroke-width="2"/>`
  const ends = `<text x="${f1(cx - R)}" y="${cy + 17}" text-anchor="middle" font-family="${FONT}" font-size="10" fill="${DIM}">0</text>
<text x="${f1(cx + R)}" y="${cy + 17}" text-anchor="middle" font-family="${FONT}" font-size="10" fill="${DIM}">${xml(g.maxLabel)}</text>`
  let text: string
  if (wide) {
    const tx = cx + R + 34
    const ch = Math.max(10, Math.floor((W - tx - 10) / 6.6))
    text = `<text x="${tx}" y="${cy - 34}" font-family="${FONT}" font-size="26" font-weight="700" fill="${c}">${xml(g.big)}</text>
<text x="${tx}" y="${cy - 9}" font-family="${FONT}" font-size="13.5" fill="${TX}">${xml(trunc(g.line1, ch))}</text>
<text x="${tx}" y="${cy + 13}" font-family="${FONT}" font-size="11.5" fill="${SUB}">${xml(trunc(g.line2, ch + 6))}</text>`
  } else {
    const ch = Math.max(10, Math.floor((W - 20) / 6.6))
    text = `<text x="${f1(cx)}" y="${cy + 38}" text-anchor="middle" font-family="${FONT}" font-size="22" font-weight="700" fill="${c}">${xml(g.big)}</text>
<text x="${f1(cx)}" y="${cy + 57}" text-anchor="middle" font-family="${FONT}" font-size="12.5" fill="${TX}">${xml(trunc(g.line1, ch))}</text>
<text x="${f1(cx)}" y="${cy + 72}" text-anchor="middle" font-family="${FONT}" font-size="11" fill="${SUB}">${xml(trunc(g.line2, ch + 6))}</text>`
  }
  const body = `<text x="12" y="18" font-family="${FONT}" font-size="10.5" font-weight="700" letter-spacing="1.3" fill="${DIM}">${xml(g.title)}</text>
${arc(0, 0.4, R, GREEN, 12, 0.85)}${arc(0.4, 0.6, R, AMBER, 12, 0.85)}${arc(0.6, 1, R, RED, 12, 0.85)}
${t > 0.002 ? arc(0, t, R + 10, c, 3) : ''}${ticks}${ends}${needle}${text}`
  return { svg: frame(W, h, body), h }
}

const CROWN = ['y..y..y', 'yy.y.yy', 'yyyyyyy', 'yryyyby']

// Crab race: one lane per chat, the crab as far along as its part of the limit,
// a trail behind it, a crown on the leader, legs faster the more it burned this hour.
const raceSvg = (W: number, lanes: Lane[], head: string, pool: string[]): { svg: string; h: number } => {
  const LANE = 56, top = 28
  const n = lanes.length
  const h = n ? top + n * LANE + 8 : top + 40
  const fin = W - 26
  const x0 = 12, x1 = fin - 4, tw = x1 - x0
  const vmax = Math.max(1e-9, ...lanes.map(l => l.value))
  const bmax = Math.max(0, ...lanes.map(l => l.burn))
  const lead = lanes.reduce((m, l, i) => (l.value > (lanes[m]?.value ?? 0) ? i : m), 0)
  const S = 0.9, CW = 30 * S
  const maxCh = Math.max(6, Math.floor((fin - x0 - 70) / 6.4))
  const defs: string[] = []
  const rows = lanes.map((l, i) => {
    const y0 = top + i * LANE, ground = y0 + LANE - 6
    const c = PIE[i % PIE.length]!
    const front = x0 + 0.85 * (l.value / vmax) * tw
    const cxp = Math.max(x0, front - CW)
    const cyp = ground - 26 * S
    const walking = l.burn > 0
    const d = walking && bmax > 0 ? 0.6 - 0.45 * (l.burn / bmax) : 0.6
    defs.push(`<linearGradient id="tr${i}" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${c}" stop-opacity="0"/><stop offset="1" stop-color="${c}" stop-opacity=".9"/></linearGradient>`)
    const crown = i === lead && l.value > 0
      ? `<g shape-rendering="crispEdges">${pix(cxp + 15 * S - 7, cyp - 10, CROWN, { y: GOLD, r: '#E5534B', b: '#378ADD' }, 2)}</g><rect class="spark" x="${f1(cxp + 15 * S + 9)}" y="${f1(cyp - 12)}" width="2" height="2" fill="#fff"/>`
      : ''
    return `<g><title>${xml(one(l.title))}: ${xml(l.label)}</title>
${i % 2 ? '' : `<rect x="0" y="${y0}" width="${W}" height="${LANE}" fill="#fff" fill-opacity=".03"/>`}
<text x="${x0}" y="${y0 + 14}" font-family="${FONT}" font-size="11.5" fill="${TX}">${xml(trunc(l.title, maxCh))}</text>
<text x="${fin - 8}" y="${y0 + 14}" text-anchor="end" font-family="${FONT}" font-size="11.5" font-weight="700" fill="${c}">${xml(l.label)}</text>
<line x1="${x0}" y1="${ground + 1}" x2="${x1}" y2="${ground + 1}" stroke="#fff" stroke-opacity=".14" stroke-dasharray="2 4"/>
<rect x="${x0}" y="${ground - 3}" width="${f1(Math.max(0, cxp + 8 - x0))}" height="3" rx="1.5" fill="url(#tr${i})"/>
${crown}<g class="ln" style="--d:${d.toFixed(2)}s">${crab(cxp, cyp, (pool?.length ? pool[i % pool.length] : undefined) ?? 'other', false, walking, S)}</g></g>`
  })
  const sq: string[] = []
  for (let y = top, r = 0; y + 4 <= h - 8; y += 4, r++)
    for (let k = 0; k < 2; k++) sq.push(`<rect x="${fin + k * 4}" y="${y}" width="4" height="4" fill="${(r + k) % 2 ? '#f2f1ee' : '#3a3a38'}"/>`)
  const flag = `<line x1="${fin + 4}" y1="6" x2="${fin + 4}" y2="${top}" stroke="#c9c9c5" stroke-width="1.5"/>${pix(fin + 5, 6, ['wkw', 'kwk'], { w: '#f2f1ee', k: '#3a3a38' }, 4)}`
  const empty = n ? '' : `<text x="${x0}" y="${top + 22}" font-family="${FONT}" font-size="12" font-style="italic" fill="${DIM}">no turns in this window yet</text>`
  const body = `<defs>${defs.join('')}</defs>
<text x="${x0}" y="18" font-family="${FONT}" font-size="10.5" font-weight="700" letter-spacing="1.3" fill="${DIM}">${xml(trunc(head, Math.floor((fin - x0) / 7)))}</text>
${n ? `<g shape-rendering="crispEdges">${sq.join('')}</g>` : ''}${flag}${rows.join('')}${empty}`
  return { svg: frame(W, h, body), h }
}

type Badge = { label: string; sub: string; on: boolean; color: string; icon: string[] }
const ICON = {
  leaf: ['.....xx', '...xxxx', '..xxxx.', '.xxxx..', '.xxx...', 'x.x....', 'x......'],
  coin: ['..xxx..', '.x.x.x.', '.x.x...', '..xxx..', '...x.x.', '.x.x.x.', '..xxx..'],
  down: ['...x...', '...x...', '...x...', 'x..x..x', '.x.x.x.', '..xxx..', '...x...'],
  flame: ['...x...', '..xx...', '..xxx.x', '.xxxxxx', 'xxx.xxx', 'xx...xx', '.xxxxx.'],
  moon: ['..xxx..', '.xx....', 'xx.....', 'xx.....', 'xx.....', '.xx....', '..xxx..'],
  sun: ['x..x..x', '.x.x.x.', '..xxx..', 'xxxxxxx', '..xxx..', '.x.x.x.', 'x..x..x'],
  glass: ['xxxxxxx', '.x...x.', '..x.x..', '...x...', '..x.x..', '.x...x.', 'xxxxxxx'],
  grid: ['x..x..x', '.......', '.......', 'x..x..x', '.......', '.......', 'x..x..x'],
  fork: ['...x...', '...x...', '..xxx..', '.x.x.x.', 'x..x..x', 'x..x..x', 'x..x..x'],
  note: ['...xxxx', '...x..x', '...x..x', '...x..x', '.xxx.xx', 'xxxx.xx', '.xx....'],
  scale: ['...x...', 'xxxxxxx', 'x..x..x', 'x..x..x', 'xx.x.xx', '...x...', '.xxxxx.'],
  shield: ['xxxxxxx', 'x.....x', 'x.x.x.x', 'x..x..x', '.x...x.', '..x.x..', '...x...'],
  up: ['...x...', '..xxx..', '.x.x.x.', 'x..x..x', '...x...', '...x...', '...x...'],
}

// Medallions, lit when earned and grey when not, and the day's savings score.
const badgeSvg = (W: number, badges: Badge[], saved: string, count: string): { svg: string; h: number } => {
  const list = badges ?? []
  const top = 30, r = 19, rowH = 2 * r + 46
  const per = Math.max(1, Math.min(Math.max(1, list.length), Math.max(4, Math.floor(W / 88))))
  const rowsN = Math.max(1, Math.ceil(list.length / per))
  const h = top + rowsN * rowH
  const cw = W / per
  const ch = Math.max(5, Math.floor(cw / 6.4))
  const items = list.map((b, i) => {
    const cx = cw * ((i % per) + 0.5)
    const cy = top + r + 2 + Math.floor(i / per) * rowH
    const ring = b.on ? b.color : '#3c3c3a'
    const tail = (s: number): string =>
      `<path d="M${f1(cx + s * 4)},${cy + 10} L${f1(cx + s * 12)},${cy + 8} L${f1(cx + s * 13)},${cy + r + 8} L${f1(cx + s * 9)},${cy + r + 4} L${f1(cx + s * 6)},${cy + r + 8} Z" fill="${ring}" fill-opacity="${b.on ? 0.85 : 1}"/>`
    return `<g><title>${xml(b.label)}: ${xml(b.sub)}</title>${tail(-1)}${tail(1)}
<circle cx="${f1(cx)}" cy="${cy}" r="${r}" fill="${b.on ? b.color : '#2a2a29'}" fill-opacity="${b.on ? 0.25 : 1}" stroke="${ring}" stroke-width="2"/>
<circle cx="${f1(cx)}" cy="${cy}" r="${r - 4}" fill="none" stroke="${b.on ? '#fff' : '#444442'}" stroke-opacity="${b.on ? 0.35 : 1}" stroke-dasharray="2 2"/>
<g shape-rendering="crispEdges">${pix(cx - 10.5, cy - 10.5, b.icon, { x: b.on ? '#f7f6f2' : '#5a5a57' }, 3)}</g>
<text x="${f1(cx)}" y="${cy + r + 21}" text-anchor="middle" font-family="${FONT}" font-size="11" font-weight="600" fill="${b.on ? TX : DIM}">${xml(trunc(b.label, ch))}</text>
<text x="${f1(cx)}" y="${cy + r + 35}" text-anchor="middle" font-family="${FONT}" font-size="9.5" fill="${DIM}">${xml(trunc(b.sub, ch + 3))}</text></g>`
  })
  const body = `<text x="12" y="18" font-family="${FONT}" font-size="10.5" font-weight="700" letter-spacing="1.3" fill="${DIM}">${xml(`BADGES · ${count}`)}</text>
<text x="${W - 12}" y="19" text-anchor="end" font-family="${FONT}" font-size="12.5" font-weight="700" fill="${GOLD}">${xml(saved)}</text>
${items.join('')}`
  return { svg: frame(W, h, body), h }
}

const badgesOf = (now: number, p5: number | undefined, streak: number): Badge[] => {
  const d = dayStats(midnight(now))
  const hk = d.turns ? d.haiku / d.turns : 0
  const op = d.cost ? d.opus / d.cost : 0
  return [
    { label: 'Haiku hero', sub: d.turns ? `${Math.round(hk * 100)}% Haiku turns` : 'no turns yet', on: d.turns > 0 && hk > 0.5, color: GREEN, icon: ICON.leaf },
    { label: 'Under budget', sub: `5h at ${pct(p5)}`, on: p5 !== undefined && p5 < 60, color: '#378ADD', icon: ICON.coin },
    { label: 'Opus-light', sub: d.cost ? `Opus ${Math.round(op * 100)}% of cost` : 'no turns yet', on: d.cost > 0 && op < 0.3, color: '#C26BE0', icon: ICON.down },
    { label: `Streak ${streak} day${streak === 1 ? '' : 's'}`, sub: '5h limit never hit', on: streak > 0, color: AMBER, icon: ICON.flame },
  ]
}
// The badges shown only after "View all badges".
const extraBadgesOf = (now: number, p7: number | undefined, daily: Record<string, number>): Badge[] => {
  const d = dayStats(midnight(now))
  const sn = d.cost ? d.sonnet / d.cost : 0
  const yday = (daily ?? {})[dayKey(now - 86400e3)]
  const tmax = (daily ?? {})[dayKey(now)]
  const hrs = d.longest / 3600e3
  return [
    { label: 'Night owl', sub: `${d.night} turns 00-05h`, on: d.night > 0, color: '#7F77DD', icon: ICON.moon },
    { label: 'Early bird', sub: `${d.early} turns 05-07h`, on: d.early > 0, color: GOLD, icon: ICON.sun },
    { label: 'Marathon', sub: `longest chat ${hrs.toFixed(1)}h`, on: hrs > 2, color: '#D85A30', icon: ICON.glass },
    { label: 'Multi-tasker', sub: `${d.chats} chats today`, on: d.chats >= 5, color: '#378ADD', icon: ICON.grid },
    { label: 'Delegator', sub: `${d.helper} helper turns`, on: d.helper >= 10, color: '#1D9E75', icon: ICON.fork },
    { label: 'Sonnet steady', sub: d.cost ? `Sonnet ${Math.round(sn * 100)}% of cost` : 'no turns yet', on: d.cost > 0 && sn > 0.7, color: '#3BA7D9', icon: ICON.note },
    { label: 'Clean slate', sub: d.cost ? `top chat ${Math.round(d.topShare * 100)}%` : 'no turns yet', on: d.chats >= 2 && d.topShare <= 0.5, color: '#BA7517', icon: ICON.scale },
    { label: 'Week warrior', sub: `weekly at ${pct(p7)}`, on: p7 !== undefined && p7 < 50, color: GREEN, icon: ICON.shield },
    { label: 'Comeback', sub: yday !== undefined && yday >= 100 ? `today max ${pct(tmax)}` : 'needs a 100% day first', on: yday !== undefined && yday >= 100 && tmax !== undefined && tmax < 20, color: RED, icon: ICON.up },
  ]
}
const savedToday = (now: number): string => {
  const d = dayStats(midnight(now))
  return `Saved ${fmtCost(Math.max(0, d.allOpus - d.cost))} today`
}

// --- Wardrobe: crab costumes unlocked for good by earning badges.
const WARDROBE = 'mission-control/wardrobe'
const ALARM = 'mission-control/alarm'
type Earn = { turns: number; hk: number; op: number; cost: number; p5?: number; streak: number; saved: number }
const UNLOCKS: { costume: string; name: string; by: string; test: (x: Earn) => boolean }[] = [
  { costume: 'light', name: 'Racer', by: 'Haiku hero', test: x => x.turns > 0 && x.hk > 0.5 },
  { costume: 'careful', name: 'Engineer', by: 'Under budget', test: x => x.p5 !== undefined && x.p5 < 60 },
  { costume: 'medium', name: 'Chef', by: 'Opus-light', test: x => x.cost > 0 && x.op < 0.3 },
  { costume: 'explore', name: 'Pirate', by: 'Streak 3', test: x => x.streak >= 3 },
  { costume: 'heavy', name: 'Detective', by: 'Streak 7', test: x => x.streak >= 7 },
  { costume: 'fable', name: 'Astronaut', by: 'Saved $5/day', test: x => x.saved >= 5 },
]
const earnOf = (now: number, p5: number | undefined, streak: number): Earn => {
  const d = dayStats(midnight(now))
  return { turns: d.turns, hk: d.turns ? d.haiku / d.turns : 0, op: d.cost ? d.opus / d.cost : 0, cost: d.cost, p5, streak, saved: Math.max(0, d.allOpus - d.cost) }
}
// Costumes the race may use: the plain crab, then each unlocked one.
const poolOf = (unlocked: string[] | undefined): string[] => ['other', ...UNLOCKS.map(u => u.costume).filter(c => Array.isArray(unlocked) && unlocked.includes(c))]

const wardrobeSvg = (W: number, unlocked: string[]): { svg: string; h: number } => {
  const cells = [{ costume: 'other', name: 'Plain', by: 'default' }, ...UNLOCKS]
  const top = 28, h = top + 72
  const cw = W / cells.length
  const ch = Math.max(4, Math.floor(cw / 6))
  const items = cells.map((c, i) => {
    const on = c.costume === 'other' || unlocked.includes(c.costume)
    const x = cw * (i + 0.5) - 15
    const sprite = crab(x, top + 6, c.costume, false, on, 1)
    return `<g><title>${xml(c.name)}: ${on ? 'unlocked' : `unlock with ${xml(c.by)}`}</title>
${on ? sprite : `<g filter="url(#sil)" opacity=".55">${sprite}</g>`}
<text x="${f1(cw * (i + 0.5))}" y="${top + 50}" text-anchor="middle" font-family="${FONT}" font-size="10.5" font-weight="600" fill="${on ? TX : DIM}">${xml(trunc(c.name, ch))}</text>
<text x="${f1(cw * (i + 0.5))}" y="${top + 63}" text-anchor="middle" font-family="${FONT}" font-size="9" fill="${on ? GREEN : DIM}">${xml(trunc(on ? (c.costume === 'other' ? 'default' : 'unlocked') : c.by, ch + 2))}</text></g>`
  })
  const body = `<defs><filter id="sil"><feColorMatrix type="matrix" values="0 0 0 0 .32  0 0 0 0 .32  0 0 0 0 .31  0 0 0 1 0"/></filter></defs>
<text x="12" y="18" font-family="${FONT}" font-size="10.5" font-weight="700" letter-spacing="1.3" fill="${DIM}">WARDROBE · ${poolOf(unlocked).length}/${cells.length}</text>
${items.join('')}`
  return { svg: frame(W, h, body), h }
}

// Red strip at the top of the pane while the 5-hour limit is at 80% or more.
const alarmSvg = (W: number, p: number): { svg: string; h: number } => {
  const h = 34
  const c = p >= 95 ? RED : AMBER
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}"><rect width="${W}" height="${h}" rx="8" fill="${c}" fill-opacity=".18" stroke="${c}"/>
<path d="M18,8 L27,25 L9,25 Z" fill="${c}"/><rect x="17.2" y="13" width="1.6" height="7" fill="${BG}"/><rect x="17.2" y="21.5" width="1.6" height="1.6" fill="${BG}"/>
<text x="36" y="21.5" font-family="${FONT}" font-size="12.5" font-weight="600" fill="${TX}">${xml(trunc(`5-hour limit at ${Math.round(p)}% · switch small jobs to Haiku/Sonnet`, Math.floor((W - 46) / 6.8)))}</text></svg>`,
    h,
  }
}

// Toast once per threshold (80%, 95%) per 5-hour window, the window known by its reset time.
const checkAlarm = async ($: any): Promise<void> => {
  const lim = (await limitsOf($)).five_hour
  const p = lim?.percent
  if (p === undefined || p < 80) return
  const win = String(lim?.resetsAt ?? '')
  const held = ((await $.store.get(ALARM)) ?? {}) as { win?: string; fired?: number[] }
  const fired = held.win === win ? held.fired ?? [] : []
  const due = [80, 95].filter(t => p >= t && !fired.includes(t))
  if (!due.length) return
  await $.store.set(ALARM, { win, fired: [...fired, ...due] })
  await $.ui.toast(`5-hour limit at ${Math.round(p)}% — switch small jobs to Haiku/Sonnet`)
}

// Unlock, for good, each costume whose badge is earned now; toast each new one.
const checkUnlocks = async ($: any): Promise<void> => {
  const p5 = (await limitsOf($)).five_hour?.percent
  const streak = streakOf(((await $.store.get(DAILY)) ?? {}) as Record<string, number>)
  const x = earnOf(Date.now(), p5, streak)
  const got = await $.store.get(WARDROBE)
  const have: string[] = Array.isArray(got) ? got : []
  const fresh = UNLOCKS.filter(u => !have.includes(u.costume) && u.test(x))
  if (!fresh.length) return
  await $.store.set(WARDROBE, [...have, ...fresh.map(u => u.costume)])
  for (const u of fresh) await $.ui.toast(`New crab unlocked: ${u.name}!`)
}

// Highest 5-hour reading of each day, kept across sessions (last 90 days).
const recordDaily = async ($: any): Promise<void> => {
  const p = (await limitsOf($)).five_hour?.percent
  if (p === undefined) return
  const all = { ...(((await $.store.get(DAILY)) ?? {}) as Record<string, number>) }
  const key = dayKey(Date.now())
  if ((all[key] ?? -1) >= p) return
  all[key] = p
  const keep = Object.keys(all).sort().slice(-90)
  await $.store.set(DAILY, Object.fromEntries(keep.map(k => [k, all[k]!])))
}

// One band above the prompt and one pane: the model working now, the helper
// agents (live, animated), tokens by model and recent hand-offs.
const PANE = 'mission-control'
const TITLE = 'Mission control'
const models = atom({ plugin: 'mission-control', key: 'models' } as const, {} as Record<string, ModelStat>)
const handoffs = atom({ plugin: 'mission-control', key: 'handoffs' } as const, [] as Handoff[])
const current = atom({ plugin: 'mission-control', key: 'current' } as const, '')
const agents = atom({ plugin: 'mission-control', key: 'agents' } as const, [] as AgentRow[])
// Tools the main chat is running right now (a long shell command, a build): shown beside the helper agents.
type ToolRun = { id: string; what: string; type: string; start: number }
const tools = atom({ plugin: 'mission-control', key: 'tools' } as const, {} as Record<string, ToolRun>)
const tick = atom({ plugin: 'mission-control', key: 'tick' } as const, 0)
// Which window the usage pane shows.
const showAllBadges = atom({ plugin: 'mission-control', key: 'showAllBadges' } as const, false)
const usageWin = atom({ plugin: 'mission-control', key: 'usageWindow' } as const, 'five_hour' as WinId)

const AGENT_MODEL: Record<string, string> = { quick: 'haiku', builder: 'sonnet', planner: 'opus', 'bug-hunter': 'opus' }
const COLOR: Record<string, string> = { Opus: '#C26BE0', Sonnet: '#3BA7D9', Haiku: '#3FB97A', Fable: '#E0A93B' }
const GREY = '#8a8a86'
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif"
const ACTIVE = ['pending', 'running', 'waiting', 'idle']
// USD per million tokens (input, output, cache read, cache write): an estimate, as savvy's.
const PRICES: [RegExp, number[]][] = [
  [/fable|mythos/, [10, 50, 1, 20]], [/opus-5-5/, [4, 20, 0.2, 8]], [/opus/, [5, 25, 0.5, 10]],
  [/sonnet-5-5/, [2, 10, 0.1, 4]], [/sonnet/, [3, 15, 0.3, 6]], [/haiku-5-5/, [0.1, 0.5, 0.01, 0.2]], [/haiku/, [1, 5, 0.1, 2]],
]
const costOf = (model: string, u: any): number => {
  const [i, o, r, w] = PRICES.find(([re]) => re.test(model.toLowerCase()))?.[1] ?? [4, 20, 0.2, 8]
  return ((u.input_tokens || 0) * i! + (u.output_tokens || 0) * o! + (u.cache_read_input_tokens || 0) * r! + (u.cache_creation_input_tokens || 0) * w!) / 1e6
}
const fmtCost = (usd: number): string => `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(1)}`
// Which crab costume each helper wears.
const COSTUME: Record<string, string> = { quick: 'light', builder: 'careful', planner: 'fable', 'bug-hunter': 'heavy', Explore: 'explore', Plan: 'fable', 'general-purpose': 'medium' }
const costumeOf = (type: string): string => COSTUME[type] ?? COSTUME[type.replace(/^[^:]*:/, '')] ?? 'other'

const short = (id: string | undefined): string => {
  const m = /(opus|sonnet|haiku|fable)/i.exec(id ?? '')
  return m ? m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase() : id || '?'
}
const col = (m: string): string => COLOR[m] ?? GREY
const k = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const dur = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}
const one = (t: string): string => t.replace(/\s+/g, ' ').trim()
const trunc = (t: string, n: number): string => {
  const s = one(t)
  return s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s
}
const xml = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const clock = (): string => new Date().toTimeString().slice(0, 5)
const bucket = (s: string): 'running' | 'failed' | 'done' =>
  ACTIVE.includes(s) ? 'running' : s === 'failed' || s === 'killed' ? 'failed' : 'done'

type View = AgentRow & { label: string }

// Stored rows, with the engine's live status and latest progress line laid over.
async function rowsOf($: any): Promise<View[]> {
  const stored = await read($, agents)
  const live: Record<string, { status: string; label: string }> = {}
  try {
    for (const a of await $.agent.list()) live[a.id] = { status: a.status, label: a.label ?? '' }
  } catch {
    // no live list: stored statuses stand
  }
  const rows: View[] = stored.map(a => ({ ...a, status: live[a.id]?.status ?? a.status, label: live[a.id]?.label ?? '' }))
  try {
    const t = Object.values(await read($, tools))
    if (t.length) {
      const model = await nowModel($)
      for (const x of t) rows.push({ id: x.id, what: x.what, type: x.type, model, status: 'running', start: x.start, tokens: 0, label: '' })
    }
  } catch {
    // tool rows are a bonus
  }
  return rows
}

// --- drawings (desktop). Periods divide one second, so the 1 s redraw of a
// running view restarts every animation in phase.
const CSS = `<style>
.t{fill:#1f1f1f}.s{fill:#5f5f5b}.m{fill:#9a9a96}.k{fill:#ecebe8}.card{fill:#f6f5f2;stroke:#e4e3df}
@media (prefers-color-scheme: dark){.t{fill:#ececec}.s{fill:#c4c4c0}.m{fill:#a0a09c}.k{fill:#2a2a29}.card{fill:#1f1f1e;stroke:#323230}}
.pulse{animation:pu 1s ease-in-out infinite}@keyframes pu{50%{opacity:.25}}
.halo{animation:ha 1s ease-out infinite;transform-box:fill-box;transform-origin:center}@keyframes ha{0%{transform:scale(.6);opacity:.7}100%{transform:scale(1.6);opacity:0}}
.spin{animation:sp 1s linear infinite;transform-box:fill-box;transform-origin:center}@keyframes sp{to{transform:rotate(360deg)}}
.sweep{animation:sw 1s ease-in-out infinite}@keyframes sw{0%{transform:translateX(-40%)}100%{transform:translateX(140%)}}
.bob{animation:bo .5s steps(1) infinite}@keyframes bo{50%{transform:translateY(-1px)}}
@media (prefers-reduced-motion: reduce){.pulse,.halo,.spin,.sweep,.bob{animation:none}}
</style>`

// The band: a breathing orb for the model answering now, then one chip per running agent.
const bandSvg = (W: number, now: string, run: View[], at: number): string => {
  const H = 30
  const m = short(now)
  const c = col(m)
  const chips: string[] = []
  let x = 120
  for (const a of run) {
    const label = `${a.model} · ${trunc(a.what, 22)} · ${dur(at - a.start)}`
    const w = Math.round(26 + label.length * 6.1)
    if (x + w > W - 4) {
      chips.push(`<text class="m" x="${x + 4}" y="19" font-family="${FONT}" font-size="11.5">+${run.length - chips.length} more</text>`)
      break
    }
    const ac = col(a.model)
    chips.push(`<g transform="translate(${x},4)">
<rect width="${w}" height="22" rx="11" fill="${ac}" opacity=".14"/>
<rect width="${w}" height="22" rx="11" fill="none" stroke="${ac}" stroke-opacity=".5"/>
<g clip-path="url(#chip${chips.length})"><rect class="sweep" x="0" y="0" width="${Math.round(w * 0.35)}" height="22" fill="${ac}" opacity=".18"/></g>
<clipPath id="chip${chips.length}"><rect width="${w}" height="22" rx="11"/></clipPath>
<circle cx="12" cy="11" r="4" fill="${ac}"/><circle class="halo" cx="12" cy="11" r="4" fill="${ac}"/>
<text class="t" x="21" y="15" font-family="${FONT}" font-size="11.5">${xml(label)}</text></g>`)
    x += w + 6
  }
  const idle = run.length === 0
    ? `<text class="m" x="120" y="19" font-family="${FONT}" font-size="11.5">no helper agents running</text>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${CSS}
<circle cx="13" cy="15" r="6" fill="${c}"${idle ? '' : ' class="pulse"'}/>
<circle class="halo" cx="13" cy="15" r="6" fill="${c}"/>
<text class="m" x="26" y="12" font-family="${FONT}" font-size="9" letter-spacing="1">WORKING</text>
<text x="26" y="25" font-family="${FONT}" font-size="13" font-weight="600" fill="${c}">${xml(m)}</text>
<rect x="110" y="6" width="1" height="18" class="k"/>
${idle}${chips.join('')}
</svg>`
}

// The pane's header: an orbit of the agents around the model answering now.
const headerSvg = (W: number, now: string, rows: View[], totalTok: number): string => {
  const H = 96
  const m = short(now)
  const c = col(m)
  const run = rows.filter(a => bucket(a.status) === 'running')
  const sats = run
    .map((a, i) => {
      const ang = (i / Math.max(1, run.length)) * Math.PI * 2
      return `<circle cx="${48 + Math.cos(ang) * 34}" cy="${48 + Math.sin(ang) * 34}" r="5" fill="${col(a.model)}"/>`
    })
    .join('')
  const done = rows.filter(a => bucket(a.status) === 'done').length
  const failed = rows.filter(a => bucket(a.status) === 'failed').length
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${CSS}
<circle cx="48" cy="48" r="34" fill="none" class="k" stroke="currentColor" stroke-opacity=".15" stroke-dasharray="3 5"/>
<g class="${run.length ? 'spin' : ''}"><circle cx="48" cy="48" r="34" fill="none" stroke="none"/>${sats}</g>
<circle class="halo" cx="48" cy="48" r="16" fill="${c}"/>
<circle cx="48" cy="48" r="16" fill="${c}"/>
<text x="48" y="52" text-anchor="middle" font-family="${FONT}" font-size="12" font-weight="700" fill="#fff">${xml(m.slice(0, 1))}</text>
<text class="m" x="98" y="30" font-family="${FONT}" font-size="9.5" letter-spacing="1.2">NOW WORKING</text>
<text x="98" y="50" font-family="${FONT}" font-size="20" font-weight="600" fill="${c}">${xml(m)}</text>
<text class="s" x="98" y="70" font-family="${FONT}" font-size="11.5">${run.length} running · ${done} done · ${failed} failed · ${k(totalTok)} agent tokens</text>
<text class="m" x="98" y="86" font-family="${FONT}" font-size="10">live · updated ${clock()}</text>
</svg>`
}

// One agent card: avatar ring that spins while it runs, title, facts, latest line and a sweep bar.
const cardSvg = (W: number, a: View, at: number): string => {
  const H = 70
  const b = bucket(a.status)
  const c = col(a.model)
  const running = b === 'running'
  const chars = Math.max(10, Math.floor((W - 70) / 6.6))
  const barW = W - 66
  const ctxPct = a.ctx ? Math.min(100, Math.round((a.ctx / 1_000_000) * 100)) : 0
  const stats = `ctx ${ctxPct}% · ${k(a.ctx ?? 0)}  ≈${fmtCost(a.cost ?? 0)}  ${dur((running ? at : a.end ?? at) - a.start)}`
  const mark = running
    ? `<circle class="pulse" cx="${W - 10}" cy="14" r="3.5" fill="${c}"/>`
    : b === 'done'
      ? `<path d="M${W - 15} 14l3.5 3.5 6.5-7" fill="none" stroke="#3B9C5F" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`
      : `<path d="M${W - 14} 10l8 8M${W - 6} 10l-8 8" stroke="#D0453F" stroke-width="1.8" stroke-linecap="round"/>`
  const cid = `bc${a.id.replace(/[^a-z0-9]/gi, '').slice(-8)}`
  const bar = running
    ? `<rect x="54" y="58" width="${barW}" height="4" rx="2" class="k"/><clipPath id="${cid}"><rect x="54" y="58" width="${barW}" height="4" rx="2"/></clipPath><g clip-path="url(#${cid})"><rect class="sweep" x="54" y="58" width="${Math.round(barW * 0.4)}" height="4" rx="2" fill="${c}"/></g>`
    : `<rect x="54" y="58" width="${barW}" height="4" rx="2" fill="${b === 'failed' ? '#D0453F' : c}" opacity=".45"/>`
  const line = a.label && one(a.label) !== one(a.what) ? a.label : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${CSS}${CRAB_CSS}
<rect x="1" y="1" width="${W - 2}" height="${H - 4}" rx="10" class="card"/>
<rect x="1" y="8" width="3" height="${H - 18}" rx="1.5" fill="${c}"/>
${crab(9, 16, costumeOf(a.type), b === 'failed', running, 1.1)}
<text class="t" x="54" y="18" font-family="${FONT}" font-size="12.5" font-weight="600">${xml(trunc(a.what, chars - 2))}</text>
<text x="54" y="33" font-family="${FONT}" font-size="10.5"><tspan fill="${c}" font-weight="600">${xml(a.model)}</tspan><tspan class="s">  ·  ${xml(a.type)}  ·  ${xml(a.status)}</tspan></text>
<text class="m" x="54" y="49" font-family="${FONT}" font-size="10" font-style="italic">${xml(trunc(line, Math.max(6, chars - 28)))}</text>
<text class="s" x="${W - 12}" y="49" text-anchor="end" font-family="${FONT}" font-size="10.5" font-variant-numeric="tabular-nums">${xml(stats)}</text>
${bar}
${mark}
</svg>`
}

// Tokens by model: one bar per model (fresh input + output; cached is text, it would dwarf the bar).
const tokensSvg = (W: number, stats: Record<string, ModelStat>): string => {
  const ids = Object.keys(stats)
  const H = 40 + ids.length * 66
  const max = Math.max(1, ...ids.map(id => stats[id]!.input + stats[id]!.output))
  const rows = ids
    .map((id, i) => {
      const s = stats[id]!
      const m = short(id)
      const c = col(m)
      const y = 38 + i * 66
      const w1 = Math.max(3, (s.input / max) * W)
      const w2 = (s.output / max) * W
      return `<text class="t" x="0" y="${y + 12}" font-family="${FONT}" font-size="14" font-weight="700" fill="${c}">${xml(m)}</text>
<text class="s" x="${W}" y="${y + 12}" text-anchor="end" font-family="${FONT}" font-size="11.5">${s.turns} turn${s.turns === 1 ? '' : 's'}</text>
<rect x="0" y="${y + 20}" width="${W}" height="14" rx="7" class="k"/>
<rect x="0" y="${y + 20}" width="${Math.min(W, w1 + w2)}" height="14" rx="7" fill="${c}" opacity=".45"/>
<rect x="0" y="${y + 20}" width="${w1}" height="14" rx="7" fill="${c}"/>
<text class="t" x="0" y="${y + 52}" font-family="${FONT}" font-size="12" font-variant-numeric="tabular-nums"><tspan fill="${c}" font-weight="700">in</tspan> ${k(s.input)}   <tspan fill="${c}" font-weight="700">out</tspan> ${k(s.output)}</text>
<text class="s" x="${W}" y="${y + 52}" text-anchor="end" font-family="${FONT}" font-size="12" font-variant-numeric="tabular-nums">cached ${k(s.cached)}</text>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${CSS}
<text class="s" x="0" y="13" font-family="${FONT}" font-size="11" font-weight="700" letter-spacing="1.4">TOKENS BY MODEL</text>
<text class="s" x="0" y="28" font-family="${FONT}" font-size="10.5">bar: solid = in, light = out</text>
${rows}
</svg>`
}

// The model as /model shows it (follows a switch at once); the last answered turn is the fallback.
const nowModel = async ($: any): Promise<string> => {
  try {
    const m = await $.session.model()
    if (m) return short(m)
  } catch {
    // fall back below
  }
  return read($, current)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    for (const [name, description] of [
      ['control', 'Open Mission control: model working now, live agents, tokens and hand-offs'],
      ['models', 'Open Mission control (models and tokens)'],
      ['agentinfo', 'Open Mission control (helper agents of this chat)'],
      ['live', 'Open Mission control (live status)'],
    ] as const) {
      await $.command.register({ name, description })
    }
    // 1 s while an agent runs (clocks tick, animations stay in phase), 15 s otherwise.
    let quiet = 0
    $.clock.every(1000, async () => {
      try {
        const run = (await read($, agents)).some(a => bucket(a.status) === 'running') || Object.keys(await read($, tools)).length > 0
        quiet = run ? 0 : quiet + 1
        if (run || quiet >= 15) {
          quiet = 0
          await update($, tick, n => n + 1)
        }
      } catch {
        // a missed refresh is harmless
      }
    })
    // Every chat's token share: read the transcripts now, then once a minute.
    const rescan = async () => {
      try {
        await scan($, costOf)
        try {
          await recordDaily($)
        } catch {
          // the streak misses one reading
        }
        try {
          await checkAlarm($)
        } catch {
          // the next scan tries again
        }
        try {
          await checkUnlocks($)
        } catch {
          // the next scan tries again
        }
        await update($, tick, n => n + 1)
      } catch {
        // try again next minute
      }
    }
    void rescan()
    $.clock.every(60000, rescan)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: USAGE_PANE }, async ($, e) => {
    await read($, tick)
    const sel = await read($, usageWin)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const lims = await limitsOf($)
    const now = Date.now()
    const v = usageView(sel, lims, now)
    const rawDaily = await $.store.get(DAILY)
    const daily = (rawDaily && typeof rawDaily === 'object' && !Array.isArray(rawDaily) ? rawDaily : {}) as Record<string, number>
    const badges = badgesOf(now, lims.five_hour?.percent, streakOf(daily))
    const saved = savedToday(now)
    const held = await $.store.get(WARDROBE)
    const unlocked: string[] = Array.isArray(held) ? held : []
    const all = await read($, showAllBadges)
    const extra = extraBadgesOf(now, lims.seven_day?.percent, daily)
    const everyBadge = [...badges, ...extra]
    const count = `${everyBadge.filter(x => x.on).length}/${everyBadge.length} badges`
    const shown = all ? everyBadge : badges
    const more = <Button key="badges-toggle" label={all ? 'Show less' : 'View all badges'} onPress={() => void update($, showAllBadges, x => !x)} />
    const p5 = lims.five_hour?.percent
    const hot = p5 !== undefined && p5 >= 80
    const tabs = (
      <Box key="tabs" flexDirection="row" gap={1}>
        {WINS.map(([id, name]) => (
          <Button key={`win-${id}`} label={name} variant={sel === id ? 'primary' : 'secondary'} onPress={() => void update($, usageWin, () => id)} />
        ))}
      </Box>
    )
    const foot = 'Shares: each chat\'s estimated cost (tokens × list price) since the window started, all chats on this PC, times the plan\'s used %. Burn: the last hour\'s (weekly: day\'s) part of that cost. Saved: today\'s turns priced as Opus minus actual. Refreshes every minute.'
    if (e.surface === 'desktop' && 'Svg' in ui) {
      const { Svg } = ui as any
      const W = Math.max(320, Math.min(900, ((e.props as any).bodyColumns || 52) * 8 - 8))
      const g = gaugeSvg(W, v.gauge)
      const r = raceSvg(W, v.lanes, v.head, poolOf(unlocked))
      const b = badgeSvg(W, shown, saved, count)
      const wd = wardrobeSvg(W, unlocked)
      const al = hot ? alarmSvg(W, p5!) : undefined
      return (
        <Box flexDirection="column" gap={1}>
          {al && <Svg key="alarm" source={al.svg} alt={`Warning: 5-hour limit at ${Math.round(p5!)}%`} width={W} height={al.h} />}
          {tabs}
          <Svg key="gauge" source={g.svg} alt={`${v.gauge.title}: ${v.gauge.big}, ${v.gauge.line1}`} width={W} height={g.h} />
          <Svg key="race" source={r.svg} alt={`${v.head}: ${v.lanes.map(l => `${l.title} ${l.label}`).join(', ') || 'no turns'}`} width={W} height={r.h} />
          <Svg key="badges" source={b.svg} alt={`${saved}. ${count}: ${shown.map(x => `${x.label} ${x.on ? 'earned' : 'not yet'}`).join(', ')}`} width={W} height={b.h} />
          {more}
          <Svg key="wardrobe" source={wd.svg} alt={`Wardrobe: ${poolOf(unlocked).length} of ${UNLOCKS.length + 1} crab costumes unlocked`} width={W} height={wd.h} />
          <Text dimColor>{foot}</Text>
        </Box>
      )
    }
    return (
      <Box flexDirection="column">
        {hot && <Text color="red">⚠ 5-hour limit at {Math.round(p5!)}% · switch small jobs to Haiku/Sonnet</Text>}
        {tabs}
        <Text bold>{v.gauge.big} · {v.gauge.line1}</Text>
        <Text dimColor>{v.gauge.line2}</Text>
        <Text> </Text>
        {v.lanes.map(l => (
          <Text>
            {l.label} {trunc(l.title, 40)}
          </Text>
        ))}
        <Text> </Text>
        <Text>{saved} · {count}: {shown.filter(x => x.on).map(x => x.label).join(' · ') || 'none yet'}</Text>
        {more}
        <Text dimColor>Wardrobe: {poolOf(unlocked).length}/{UNLOCKS.length + 1} crabs unlocked</Text>
      </Box>
    )
  })

  for (const name of ['control', 'models', 'agentinfo', 'live']) {
    on('command.run', { command: name }, async $ => {
      await $.ui.open({ id: PANE, title: TITLE })
      return { text: 'Mission control opened.' }
    })
  }

  // A tool the main chat is running shows as a running card until it answers.
  on('tool.call', async ($, e, next) => {
    const x = e as any
    if (x.agentId || !x.tool_use_id || /^mcp__ccd_turn__|^SendMessage$/.test(String(x.tool))) return next(e)
    const id = `tool:${x.tool_use_id}`
    try {
      const what = one(String(x.description ?? x.command ?? x.file_path ?? x.pattern ?? x.query ?? x.prompt ?? x.tool)).slice(0, 70)
      await update($, tools, all => ({ ...all, [id]: { id, what, type: String(x.tool), start: Date.now() } }))
    } catch {
      // never block a tool
    }
    try {
      return await next(e)
    } finally {
      try {
        await update($, tools, all => {
          const { [id]: _gone, ...rest } = all
          return rest
        })
      } catch {
        // never block
      }
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const model = e.model ?? AGENT_MODEL[e.subagentType] ?? 'agent default'
    try {
      const what = one(e.description).slice(0, 60)
      await update($, handoffs, list => [...list, { at: clock(), agent: e.subagentType, model: short(model), what }].slice(-10))
      await $.ui.toast(`${short(model)} took over: ${what}`)
    } catch {
      // never block a hand-off
    }
    const res = await next(e)
    try {
      if (res && !res.deny && res.agentId) {
        const id = res.agentId
        const m = short(res.model || model)
        await update($, agents, list =>
          [...list.filter(a => a.id !== id), { id, what: e.description, type: e.subagentType, model: m, status: 'running', start: Date.now(), tokens: 0 }].slice(-50),
        )
      }
    } catch {
      // never block
    }
    return res
  })

  on('turn.complete', async ($, e, next) => {
    const u = e.usage
    const aid = e.agentId
    if (aid) {
      try {
        const add = u ? u.input_tokens + u.cache_creation_input_tokens + u.output_tokens : 0
        await update($, agents, list =>
          list.map(a => (a.id === aid ? { ...a, tokens: a.tokens + add, ctx: u ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens : a.ctx, cost: (a.cost ?? 0) + (u ? costOf(u.model, u) : 0), end: Date.now(), status: e.reason === 'answer' ? 'completed' : 'failed' } : a)),
        )
      } catch {
        // never block
      }
    }
    if (u) {
      await update($, models, all => {
        const old = all[u.model] ?? { turns: 0, input: 0, output: 0, cached: 0 }
        return {
          ...all,
          [u.model]: {
            turns: old.turns + 1,
            input: old.input + u.input_tokens + u.cache_creation_input_tokens,
            output: old.output + u.output_tokens,
            cached: old.cached + u.cache_read_input_tokens,
          },
        }
      })
      if (!aid) {
        await update($, current, () => u.model)
        await $.ui.status(`⚡ ${short(u.model)}`)
      }
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    await read($, tick)
    const now = await nowModel($)
    const rows = await rowsOf($)
    const run = rows.filter(a => bucket(a.status) === 'running')
    if (e.props.hasSurvey || (!now && run.length === 0)) return next(e)

    const drawn = await Promise.resolve(next(e)).catch(() => null)
    const below = drawn && typeof drawn === 'object' && (drawn as { type?: string }).type !== 'engine' ? drawn : null
    const ui = $.ui.resolve(e)
    const { Box, Button, Text } = ui
    const open = <Button key="mc-open" label={run.length ? `◉ Control · ${run.length}` : '◉ Control'} onPress={() => void $.ui.open({ id: PANE, title: TITLE })} />
    const at = Date.now()
    const lims = await limitsOf($)
    const usageBtn = <Button key="mc-usage" label={`${(lims.five_hour?.percent ?? 0) >= 80 ? '⚠' : '◔'} Usage ${pct(lims.five_hour?.percent)} · ${pct(lims.seven_day?.percent)}`} onPress={() => void $.ui.open({ id: USAGE_PANE, title: 'Usage by chat' })} />

    if (e.surface !== 'terminal' && 'Svg' in ui) {
      const { Svg } = ui as any
      const W = Math.max(200, Math.min(1600, (e.props.bodyColumns || 100) * 8 - 440))
      return (
        <Box flexDirection="column">
          <Box flexDirection="row" alignItems="center" gap={1}>
            {open}
            <Svg source={bandSvg(W, now, run, at)} alt={`Working: ${short(now)}, ${run.length} agents running`} width={W} height={30} />
            <Box flexGrow={1} />
            {usageBtn}
          </Box>
          {below}
        </Box>
      )
    }
    const first = run[0]
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text color="cyan">◉</Text>
          <Text>Working: {short(now)}</Text>
          {first && (
            <Text dimColor>
              · {first.model} {trunc(first.what, 30)} {dur(at - first.start)}
              {run.length > 1 ? ` +${run.length - 1}` : ''}
            </Text>
          )}
          {open}
        </Box>
        {below}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await read($, tick)
    const ui = $.ui.resolve(e)
    const { Box, Text } = ui
    const stats = await read($, models)
    const hops = await read($, handoffs)
    const now = await nowModel($)
    const rows = await rowsOf($)
    const at = Date.now()
    const run = rows.filter(a => bucket(a.status) === 'running').sort((a, b) => a.start - b.start)
    const rest = rows.filter(a => bucket(a.status) !== 'running').reverse().slice(0, 12)
    const totalTok = rows.reduce((t, a) => t + a.tokens, 0)

    if (e.surface === 'desktop' && 'Svg' in ui) {
      const { Svg } = ui as any
      const W = Math.max(240, Math.min(900, ((e.props as any).bodyColumns || 40) * 8 - 8))
      return (
        <Box flexDirection="column" gap={1}>
          <Svg key="head" source={headerSvg(W, now, rows, totalTok)} alt={`Now working ${short(now)}`} width={W} height={96} />
          <Text dimColor>RUNNING · {run.length}</Text>
          {run.length === 0 && <Text dimColor>No helper agents running.</Text>}
          {run.map(a => (
            <Svg key={`r-${a.id}`} source={cardSvg(W, a, at)} alt={`${a.what}: ${a.model}, running`} width={W} height={70} />
          ))}
          {rest.length > 0 && <Text dimColor>FINISHED · {rest.length}</Text>}
          {rest.map(a => (
            <Svg key={`d-${a.id}`} source={cardSvg(W, a, at)} alt={`${a.what}: ${a.model}, ${a.status}`} width={W} height={70} />
          ))}
          {Object.keys(stats).length > 0 && (
            <Svg key="tok" source={tokensSvg(W, stats)} alt="Tokens by model" width={W} height={40 + Object.keys(stats).length * 66} />
          )}
          <Text dimColor>RECENT HAND-OFFS</Text>
          {hops.length === 0 && <Text dimColor>None yet.</Text>}
          {hops
            .slice()
            .reverse()
            .map((hop, i) => (
              <Text>
                <Text dimColor>{hop.at} </Text>
                <Text color={col(hop.model)}>{hop.model}</Text>
                <Text> via {hop.agent}: {hop.what}</Text>
              </Text>
            ))}
          <Text dimColor>Plan limits: /usage in the app.</Text>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Text bold>Now working: {short(now) || 'waiting'}</Text>
        <Text dimColor>
          {run.length} running · {rows.length - run.length} finished · {k(totalTok)} agent tokens · {clock()}
        </Text>
        <Text> </Text>
        <Text bold>Running ({run.length})</Text>
        {run.length === 0 && <Text dimColor>No helper agents running.</Text>}
        {run.map(a => (
          <Text>
            ◐ {a.model} · {trunc(a.what, 40)} · {dur(at - a.start)}
          </Text>
        ))}
        {rest.length > 0 && <Text bold>Finished</Text>}
        {rest.map(a => (
          <Text dimColor>
            {bucket(a.status) === 'done' ? '✓' : '✕'} {a.model} · {trunc(a.what, 40)} · {k(a.tokens)} tok
          </Text>
        ))}
        <Text> </Text>
        <Text bold>Tokens by model</Text>
        {Object.keys(stats).map(id => (
          <Text>
            {short(id)}: {stats[id]!.turns} turns, {k(stats[id]!.input)} in, {k(stats[id]!.output)} out, {k(stats[id]!.cached)} cached
          </Text>
        ))}
        <Text> </Text>
        <Text bold>Recent hand-offs</Text>
        {hops
          .slice()
          .reverse()
          .map(hop => (
            <Text>
              {hop.at} {hop.model} via {hop.agent}: {hop.what}
            </Text>
          ))}
      </Box>
    )
  })
}

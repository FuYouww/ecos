window.__ModuleLoader__.load({
  id: '@dafeiyu/web-artifacts',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const C = {
      text: 'var(--dsw-alias-label-primary, #d9edf8)',
      muted: 'var(--dsw-alias-label-tertiary, #7e9bb0)',
      border: 'var(--dsw-alias-border-l2, rgba(120,210,255,.16))',
      panel: 'var(--dsw-alias-bg-layer-2, rgba(10,24,40,.68))',
      cyan: '#67e8f9',
      gold: '#ffd166',
      green: '#7ee7b0',
      red: '#ff8f9a',
      violet: '#b69cff',
    }

    const cardStyle = {
      border: '1px solid ' + C.border,
      borderRadius: 14,
      background: C.panel,
      padding: 14,
      minWidth: 0,
    }

    // 2026-11-29 T1-2: /queue 早就返回了 asOf（快照 mtime），前端一直把它丢掉。
    // 绝对时间戳没人算得出来「这是多久以前的」，换算成「· 15.5h 前」才看得出快照是否过期。
    // 超过 24h 算陈旧，标黄 —— 一个 3 天前的待办清单不该长得跟刚刚的一样。
    const STALE_HOURS = 24
    function ageHours(iso) {
      const t = Date.parse(String(iso || ''))
      if (!Number.isFinite(t)) return null
      return (Date.now() - t) / 3600000
    }
    function ageLabel(hours) {
      if (hours === null) return null
      if (hours < 1) return Math.max(0, Math.round(hours * 60)) + 'm 前'
      return (Math.round(hours * 10) / 10).toFixed(1) + 'h 前'
    }

    function Badge({ online, authRequired }) {
      const color = !online ? C.red : authRequired ? C.gold : C.green
      const label = !online ? '未启动' : authRequired ? '在线·需认证' : '在线'
      return h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: 5, color, fontSize: 11, whiteSpace: 'nowrap' },
      }, h('span', {
        style: { width: 7, height: 7, borderRadius: '50%', background: color, boxShadow: online ? '0 0 8px ' + color : 'none' },
      }), label)
    }

    function Action({ children, onClick, disabled }) {
      return h('button', {
        onClick, disabled,
        style: {
          border: '1px solid ' + C.border, borderRadius: 8, background: 'transparent',
          color: disabled ? C.muted : C.cyan, padding: '4px 9px', fontSize: 11,
          cursor: disabled ? 'default' : 'pointer',
        },
      }, children)
    }

    function LinkCard({ item }) {
      const [copied, setCopied] = useState(false)
      const [starting, setStarting] = useState(false)
      const [notice, setNotice] = useState('')
      const [startError, setStartError] = useState('')
      async function copy() {
        try { await navigator.clipboard.writeText(item.url); setCopied(true); setTimeout(() => setCopied(false), 1200) } catch {}
      }
      const origin = item.url.replace(/\/$/, '')

      async function openExternal() {
        setNotice('正在交给默认浏览器…')
        try {
          const res = await fetch('/api/web-artifacts/external?origin=' + encodeURIComponent(origin), { cache: 'no-store' })
          const data = await res.json()
          if (!res.ok || !data.ok) throw new Error(data.error || '打开失败')
          setNotice('已交给默认浏览器')
        } catch (e) {
          setNotice('失败：' + String(e?.message || e))
        }
      }

      async function startAndOpen() {
        setStarting(true)
        setStartError('')
        setNotice('正在启动服务…')
        try {
          const res = await fetch('/api/web-artifacts/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ origin }),
          })
          const data = await res.json()
          if (!res.ok || !data.started) throw new Error(data.error || '启动失败')
          const waitMs = Number(data.waitMs || 12000)
          const deadline = Date.now() + waitMs
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 1000))
            const snap = await fetch('/api/web-artifacts', { cache: 'no-store' }).then((r) => r.json())
            const found = (snap.endpoints || []).find((x) => x.id === item.id)
            if (found?.online) {
              await openExternal()
              setStarting(false)
              return
            }
          }
          throw new Error('启动超时，请查看服务日志')
        } catch (e) {
          setStartError(String(e?.message || e))
          setNotice('')
        } finally {
          setStarting(false)
        }
      }

      return h('div', { style: cardStyle },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' } },
          h('div', { style: { minWidth: 0 } },
            h('div', { style: { fontWeight: 600, color: C.text, fontSize: 15, lineHeight: 1.35 } }, item.title),
            item.subtitle
              ? h('div', { style: { color: C.muted, fontSize: 10, marginTop: 3, letterSpacing: '.03em' } }, item.subtitle)
              : null),
          h(Badge, { online: item.online, authRequired: item.authRequired })),
        h('a', {
          href: item.url, target: '_blank', rel: 'noreferrer',
          style: { display: 'block', color: C.cyan, fontSize: 12, margin: '8px 0', wordBreak: 'break-all' },
        }, item.url),
        item.authRequired ? h('div', { style: { color: C.gold, fontSize: 10, marginBottom: 5 } }, '直接打开裸地址会返回 401；请用“打开登录页”。') : null,
        h('div', { style: { color: C.text, fontSize: 12, lineHeight: 1.65 } }, item.purpose || '本机 Web 服务'),
        h('div', { style: { marginTop: 9, color: C.muted, fontSize: 11, lineHeight: 1.65 } },
          h('div', { style: { color: C.gold, marginBottom: 3 } }, '打开前提'),
          ...item.requirements.map((line, index) => h('div', { key: index }, '· ' + line))),
        notice ? h('div', { style: { color: C.muted, fontSize: 10, marginTop: 5 } }, notice) : null,
        startError ? h('div', { style: { color: C.red, fontSize: 10, marginTop: 5 } }, startError) : null,
        h('div', { style: { display: 'flex', gap: 7, marginTop: 10, flexWrap: 'wrap' } },
          item.current
            ? h(Action, { disabled: true }, '当前窗口')
            : item.online
              ? h(Action, { onClick: openExternal }, item.authRequired ? '打开登录页' : '打开页面')
              : (item.canStart
                ? h(Action, { onClick: startAndOpen, disabled: starting }, starting ? '启动中…' : '启动并打开')
                : h(Action, { disabled: true }, '未启动')),
          h(Action, { onClick: copy }, copied ? '已复制' : '复制地址')))
    }

    function ReportRow({ report }) {
      const [state, setState] = useState('')
      async function open() {
        setState('打开中…')
        try {
          const res = await fetch('/api/web-artifacts/open', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: report.path }),
          })
          const data = await res.json()
          setState(data.ok ? '已打开' : '失败：' + (data.error || res.status))
        } catch (e) {
          setState('失败：' + String(e?.message || e))
        }
      }
      return h('div', {
        style: { display: 'flex', gap: 10, alignItems: 'flex-start', padding: '8px 0', borderBottom: '1px solid ' + C.border },
      },
      h('span', { style: { width: 7, height: 7, flex: 'none', borderRadius: '50%', background: report.exists === false ? C.muted : C.green, marginTop: 5 } }),
      h('div', { style: { minWidth: 0, flex: 1 } },
        h('code', { style: { color: C.cyan, fontSize: 11, wordBreak: 'break-all' } }, report.path),
        h('div', { style: { color: C.text, fontSize: 11, marginTop: 2 } }, report.title || ''),
        report.purpose ? h('div', { style: { color: C.muted, fontSize: 11, marginTop: 2, lineHeight: 1.55 } }, report.purpose) : null,
        state ? h('div', { style: { color: C.muted, fontSize: 10, marginTop: 2 } }, state) : null),
      h(Action, { onClick: open }, '打开文件'))
    }

    function Panel() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      // 2026-11-29 TAB-QUEUE: 队列三口径单独取，失败时不许显示 0
      const [queue, setQueue] = useState(null)

      useEffect(() => {
        let alive = true
        fetch('/api/web-artifacts/queue', { cache: 'no-store' })
          .then((res) => res.json())
          .then((json) => { if (alive) setQueue(json) })
          .catch((e) => { if (alive) setQueue({ error: 'fetch', detail: String(e?.message || e) }) })
        return () => { alive = false }
      }, [])

      // 2026-11-29 LOGS: 点开看尾部，不整读大文件（后端只给 64KB 再切行）
      const [logList, setLogList] = useState(null)
      const [logOpen, setLogOpen] = useState(null)
      // 2026-11-29 NOTIFY: 未读通知条。只读 pending-notify.jsonl，
      // 不在这里标已读 —— 标记由心跳的 notify-flush 负责，这里只负责「看见」。
      const [notify, setNotify] = useState(null)
      const [notifyDismissed, setNotifyDismissed] = useState(false)

      // 2026-11-29 T0-1: 余额单独取。面板原来一个字都没有余额 ——
      // 而余额决定「还能不能干活」，比入口在线与否更该在第一屏。
      // 账龄（stale_days）由后端从 balance_source 的 self_age_min 算，超过 24h 由后端置 stale。
      const [budget, setBudget] = useState(null)

      useEffect(() => {
        let alive = true
        fetch('/api/web-artifacts/budget', { cache: 'no-store' })
          .then((r) => r.json())
          .then((j) => { if (alive) setBudget(j) })
          .catch((e) => { if (alive) setBudget({ error: 'fetch', detail: String(e?.message || e) }) })
        return () => { alive = false }
      }, [])

      useEffect(() => {
        let alive = true
        fetch('/api/web-artifacts/notify', { cache: 'no-store' })
          .then((r) => r.json())
          .then((j) => { if (alive) setNotify(j) })
          .catch(() => { if (alive) setNotify({ count: 0 }) })
        return () => { alive = false }
      }, [])

      useEffect(() => {
        let alive = true
        fetch('/api/web-artifacts/logs', { cache: 'no-store' })
          .then((res) => res.json())
          .then((json) => { if (alive) setLogList(json) })
          .catch(() => { if (alive) setLogList({ error: 'fetch' }) })
        return () => { alive = false }
      }, [])

      // 2026-11-29 E1: 点一行待办就地展开 why / accept / deps / status。
      // 只存「当前展开的那条」+ 它的详情；详情回来时如果用户已经点了别的行，
      // 靠 detail.id !== openId 把它丢掉 —— 否则慢请求会把新点的行冲成旧内容。
      const [openId, setOpenId] = useState('')
      const [detail, setDetail] = useState(null)

      async function toggleItem(id) {
        if (openId === id) { setOpenId(''); return }
        setOpenId(id)
        setDetail({ id, loading: true })
        try {
          const r = await fetch('/api/web-artifacts/queue/item?id=' + encodeURIComponent(id), { cache: 'no-store' })
          const j = await r.json()
          // id 放最后：后端回了什么 id 都不许盖掉「我点的是哪一行」——否则错位的响应会挂到别的行上，
          // 或者干脆谁都不挂（展开块凭空消失）。
          setDetail(Object.assign({}, j, { id }))
        } catch (e) {
          setDetail({ id, error: 'fetch', detail: String(e?.message || e) })
        }
      }

      // 2026-11-29 E3: 相关日志只在点「看相关日志」时才查（扫一遍日志要几十毫秒，不点就不查）。
      // id 同样放最后：别让后端回的 id 顶掉「这是哪一行查的」。
      const [itemLogs, setItemLogs] = useState(null)

      async function loadItemLogs(id) {
        setItemLogs({ id, loading: true })
        try {
          const r = await fetch('/api/web-artifacts/queue/item/logs?id=' + encodeURIComponent(id), { cache: 'no-store' })
          const j = await r.json()
          setItemLogs(Object.assign({}, j, { id }))
        } catch (e) {
          setItemLogs({ id, error: 'fetch', detail: String(e?.message || e) })
        }
      }

      // 2026-11-29 E1: 展开块。字段空了就说「队列里没写」，不替它补一句话 ——
      // 补出来的话和真写过的分不开，下一次读的人会当真。
      function renderDetail(x) {
        if (!detail || detail.id !== x.id) return null
        const box = { padding: '4px 0 7px 14px', borderLeft: '2px solid ' + C.border, marginLeft: 3 }
        if (detail.loading) {
          return h('div', { style: Object.assign({}, box, { color: C.muted, fontSize: 11 }) }, '读取中…')
        }
        if (detail.error) {
          // 红字给的是**原因**，不是笼统的「加载失败」：not_found / unreadable / bad_request / fetch 各说各的
          const why = detail.error === 'not_found'
            ? '队列里没有 id=' + (detail.id || x.id) + ' 这条（not_found）'
            : detail.error === 'unreadable'
              ? '队列文件读不到：' + (detail.detail || '') + '（不是「没有这条」）'
              : detail.error === 'bad_request'
                ? '请求没带 id（bad_request）'
                : '读取失败：' + (detail.detail || detail.error)
          return h('div', { style: Object.assign({}, box, { color: C.red, fontSize: 11, lineHeight: 1.6 }), 'data-wa-detail': detail.id, 'data-wa-error': detail.error }, why)
        }
        const deps = Array.isArray(detail.deps) ? detail.deps : []
        const line = (label, value, missed) => h('div', {
          style: { fontSize: 11, lineHeight: 1.65, color: missed ? C.gold : C.text },
        }, h('span', { style: { color: C.muted } }, label), value)

        // 2026-11-29 E3: 「看相关日志」。按钮不是我猜出来的链接，是后端按两条判据查出来的；
        // 查不到就写「无法确定对应关系」，一个都不给 —— 宁可没有，也不给一个看起来像的最像的。
        const btnStyle = {
          border: '1px solid ' + C.border, borderRadius: 6, background: 'transparent',
          color: C.cyan, padding: '2px 7px', fontSize: 10, cursor: 'pointer',
        }
        const logs = itemLogs && itemLogs.id === detail.id ? itemLogs : null
        const logsBlock = (() => {
          if (!logs) {
            return h('div', { style: { marginTop: 6 } },
              h('button', { 'data-wa-logs-btn': detail.id, onClick: () => loadItemLogs(detail.id), style: btnStyle }, '看相关日志'))
          }
          if (logs.loading) return h('div', { style: { marginTop: 6, color: C.muted, fontSize: 10 } }, '查相关日志…')
          if (logs.error) {
            return h('div', { style: { marginTop: 6, color: C.red, fontSize: 10, lineHeight: 1.6 }, 'data-wa-logs': 'error' },
              '日志查询失败：' + (logs.detail || logs.error))
          }
          if (logs.list_available) {
            const hitTail = logOpen && (logs.matched || []).some((m) => m.file === logOpen.file)
            return h('div', { style: { marginTop: 6 }, 'data-wa-logs': 'yes' },
              h('div', { style: { color: C.muted, fontSize: 10, lineHeight: 1.5, marginBottom: 3 } },
                '相关日志 ' + (logs.matched || []).length + ' 个 · ' + logs.note),
              ...(logs.matched || []).map((m) => h('div', { key: m.file, style: { marginBottom: 4 } },
                h('button', { 'data-wa-log-file': m.file, onClick: () => openLog(m.file), style: btnStyle },
                  m.file.split('/').pop() + (m.line ? ' · 第 ' + m.line + ' 行' : ' · 文件名命中')),
                h('div', { style: { color: C.muted, fontSize: 10, lineHeight: 1.5, marginTop: 2, wordBreak: 'break-all' } }, m.text || ''))),
              hitTail
                ? h('div', { style: { marginTop: 3 } },
                    h('div', { style: { color: C.muted, fontSize: 10 } },
                      logOpen.file + (logOpen.truncated ? '（只读尾部）' : '')),
                    logOpen.loading
                      ? h('div', { style: { fontSize: 10, color: C.muted } }, '读取中…')
                      : logOpen.error
                        ? h('div', { style: { fontSize: 10, color: C.red } }, '读不到：' + (logOpen.detail || logOpen.error))
                        : h('pre', {
                            style: { margin: 0, fontSize: 9, lineHeight: 1.45, maxHeight: 150, overflow: 'auto',
                                     color: C.muted, whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
                          }, (logOpen.lines || []).slice(-12).join('\n')))
                : null)
          }
          return h('div', { style: { marginTop: 6, color: C.gold, fontSize: 10, lineHeight: 1.55 }, 'data-wa-logs': 'none' },
            '无法确定对应关系：' + (logs.why || '日志里找不到能确定归属的线索'))
        })()

        return h('div', { style: box, 'data-wa-detail': detail.id },
          line('为什么：', detail.why || '（队列里没写 why）', !detail.why),
          line('怎么算做完：', detail.accept || '（队列里没写 accept）', !detail.accept),
          line('依赖：', deps.length ? deps.join('、') : '无'),
          line('状态：', (detail.status || '?') + ' · 优先级 ' + (detail.prio || '未标')),
          logsBlock)
      }

      // 2026-11-29 E2: 「其中待设计 67」点得开。
      // 打开后**只有两种话可说**：要么列出 id，要么明说「无明细，queue-health 只给计数」。
      // 不在这里编第三句（比如把 task-queue 现算一份贴上去）—— 数对不上时没人看得出来是两批。
      const [designOpen, setDesignOpen] = useState(false)
      const [design, setDesign] = useState(null)

      async function toggleDesign() {
        if (designOpen) { setDesignOpen(false); return }
        setDesignOpen(true)
        if (design) return                      // 取到过就不再打一次
        setDesign({ loading: true })
        try {
          const r = await fetch('/api/web-artifacts/queue/needs-design', { cache: 'no-store' })
          setDesign(await r.json())
        } catch (e) {
          setDesign({ error: 'fetch', detail: String(e?.message || e) })
        }
      }

      async function openLog(file) {
        // 先占位：不设 file 的话，日志块和内联尾部都不知道「正在读哪个文件」，会一片空白
        setLogOpen({ file, loading: true })
        try {
          const r = await fetch('/api/web-artifacts/logs/tail?lines=80&file=' + encodeURIComponent(file), { cache: 'no-store' })
          setLogOpen(await r.json())
        } catch (e) {
          setLogOpen({ file, error: 'fetch', detail: String(e?.message || e) })
        }
      }

      async function load() {
        setBusy(true)
        setError('')
        try {
          const res = await fetch('/api/web-artifacts', { cache: 'no-store' })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          setData(await res.json())
        } catch (e) {
          setError(String(e?.message || e))
        } finally {
          setBusy(false)
        }
      }

      useEffect(() => {
        let alive = true
        fetch('/api/web-artifacts', { cache: 'no-store' })
          .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
          .then((json) => { if (alive) setData(json) })
          .catch((e) => { if (alive) setError(String(e?.message || e)) })
          .finally(() => { if (alive) setBusy(false) })
        return () => { alive = false }
      }, [])

      if (error) {
        return h('div', { style: { color: C.text, padding: 8 } },
          h('h3', { style: { margin: '0 0 8px' } }, '成果总览'),
          h('p', { style: { color: C.red, fontSize: 12 } }, '加载失败：' + error),
          h(Action, { onClick: load }, '重试'))
      }
      // 2026-11-29 审计 Q3：契约一旦变（少字段 / 错误形状换了）就会渲染出 undefined。
      // 先验字段齐全，不齐一律当错误显示 —— 绝不把 undefined 或假 0 印到脸上。
      const queueNode = (() => {
        if (!queue) return h('span', null, '任务：读取中…')
        const okFields = ['total', 'active', 'open', 'archived'].every((k) => typeof queue[k] === 'number')
        if (queue.error || !okFields) {
          const why = queue.detail || (okFields ? '未知错误' : '返回字段不全')
          return h('span', { style: { color: C.red } }, '任务队列读取失败：' + why)
        }
        // 2026-11-29 T2-1: needs_design 来自 queue-health.json，它的分母是 89（含归档），
        // 跟左边「待办 28」（不含归档）不是同一个口径 —— 只并排写，不许相加。
        const designNode = typeof queue.needs_design === 'number'
          ? h('span', {
              'data-wa-design-toggle': String(queue.needs_design),
              onClick: toggleDesign,
              style: { cursor: 'pointer', color: designOpen ? C.cyan : 'inherit', textDecoration: 'underline dotted' },
            }, ' · 其中待设计 ' + queue.needs_design + (designOpen ? '（收起）' : '（点开）'))
          : h('span', { style: { color: C.gold } }, ' · 其中待设计 读不到')
        const hours = ageHours(queue.asOf)
        const label = ageLabel(hours)
        return h('span', null, '任务：总 ' + queue.total + ' · 在册 ' + queue.active + ' · 待办 ',
          h('strong', { style: { color: C.text } }, String(queue.open)),
          designNode,
          ' · 归档 ' + queue.archived,
          label
            ? h('span', { style: { color: hours > STALE_HOURS ? C.gold : C.muted } }, ' · ' + label)
            : h('span', { style: { color: C.gold } }, ' · 快照时间读不到'))
      })()

      // 2026-11-29 T0-1: 余额行。整套样式由 stale 决定 ——
      // 账龄超 24h 或读不到 age 时整行变黄：一个 19.8 天前的余额不能长得像刚查的。
      const budgetNode = (() => {
        if (!budget) return h('span', { style: { color: C.muted, fontSize: 11 } }, '余额：读取中…')
        if (budget.error) {
          const why = budget.detail || budget.error
          return h('span', { style: { color: C.red, fontSize: 11 } }, '余额读取失败：' + why)
        }
        const days = typeof budget.stale_days === 'number' ? budget.stale_days : null
        const ageText = days === null ? '账龄未知' : days + ' 天前'
        const money = typeof budget.balance === 'number' ? budget.balance.toFixed(2) : String(budget.balance)
        return h('div', {
          style: { fontSize: 12, lineHeight: 1.6, color: budget.stale ? C.gold : C.text },
        },
          '余额 ' + money + ' · 模式 ' + budget.mode + ' · 来源 ' + budget.source + ' · ' + ageText,
          budget.stale ? '（账龄超 24h，余额可能已过期）' : '')
      })()

      // 2026-11-29 E2: 点开后的明细块。三句话三种真相，不许混：
      //   有 id 列表 → 列出来（条数与计数不一致就当场标出来）
      //   没 id 列表 → 「N 条（无明细，queue-health 只给计数）」
      //   读不到     → 红字，说清是读不到
      const designBlock = (() => {
        if (!designOpen) return null
        const box = Object.assign({}, cardStyle, { padding: '8px 10px' })
        if (!design || design.loading) {
          return h('div', { style: Object.assign({}, box, { color: C.muted, fontSize: 11 }) }, '待设计明细读取中…')
        }
        if (design.error) {
          return h('div', { style: Object.assign({}, box, { color: C.red, fontSize: 11 }) },
            '待设计明细读取失败：' + (design.detail || design.error))
        }
        if (design.list_available) {
          const ids = Array.isArray(design.ids) ? design.ids : []
          return h('div', { style: box, 'data-wa-design-list': String(ids.length) },
            h('div', { style: { fontSize: 11, color: C.text, marginBottom: 4 } },
              '待设计明细 ' + ids.length + ' 条'
              + (design.count_mismatch ? '（⚠ 与计数 ' + design.needs_design + ' 不一致，不补齐不截断）' : '')),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 5 } },
              ...ids.map((id) => h('span', {
                key: String(id),
                onClick: () => toggleItem(String(id)),
                style: { fontSize: 10, padding: '1px 6px', borderRadius: 999, border: '1px solid ' + C.border,
                         color: C.cyan, fontFamily: 'ui-monospace,monospace', cursor: 'pointer' },
              }, String(id)))))
        }
        return h('div', { style: Object.assign({}, box, { fontSize: 11, lineHeight: 1.6, color: C.text }), 'data-wa-design-note': 'no-list' },
          design.needs_design + ' 条（无明细，queue-health 只给计数）',
          h('div', { style: { color: C.muted, fontSize: 10, marginTop: 3 } }, String(design.why || '')),
          design.at ? h('div', { style: { color: C.muted, fontSize: 10 } }, '计数时间：' + design.at) : null)
      })()

      if (!data) return h('div', { style: { color: C.muted, padding: 8, fontSize: 12 } }, busy ? '正在汇总…' : '正在读取…')

      return h('div', { style: { color: C.text, display: 'flex', flexDirection: 'column', gap: 14 } },
        notify && notify.count > 0 && !notifyDismissed && h('div', {
          style: { display: 'flex', alignItems: 'flex-start', gap: 10, padding: '8px 10px', borderRadius: 6,
                   background: 'rgba(224,168,60,0.12)', border: '1px solid rgba(224,168,60,0.35)' },
        },
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 12, color: C.text, marginBottom: 2 } }, '未读通知 ' + notify.count + ' 条'),
            h('div', { style: { fontSize: 11, color: C.muted, lineHeight: 1.5 } },
              (function () {
                const last = (notify.unread && notify.unread[notify.unread.length - 1]) || {}
                return (last.title || '') + (last.body ? ' · ' + last.body : '')
              })())),
          h('span', { onClick: () => setNotifyDismissed(true),
                      style: { cursor: 'pointer', fontSize: 15, color: C.muted, padding: '0 4px', lineHeight: 1 } }, '×')),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' } },
          h('div', null,
            h('h3', { style: { margin: 0, fontSize: 17 } }, '成果总览'),
            h('p', { style: { margin: '5px 0 0', color: C.muted, fontSize: 12, lineHeight: 1.6 } },
              '自动发现本机 Web 入口、本地报告与当前 profile 插件；不写死端口和文件清单。')),
          h(Action, { onClick: load, disabled: busy }, busy ? '刷新中…' : '刷新')),

        // 2026-11-29 T0-1: 余额行放第一屏（标题下、统计行上）。
        budgetNode,

        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11, color: C.muted } },
          queueNode,
          h('span', null, '验收：', h('strong', { style: { color: C.red } }, data.verdict)),
          h('span', null, '入口：' + data.counts.online + ' / ' + data.counts.endpoints),
          h('span', null, '需认证：' + data.counts.authRequired),
          // 2026-11-29 T1-1: 「报告：80」原来是截断上限当总数（真数 125）。
          // 现在写「共 N · 列 M」；目录读不到时给红字，绝不印 0。
          data.reports_error
            ? h('span', { style: { color: C.red } }, '报告：reports/ 目录不存在')
            : h('span', null, '报告：共 ' + (typeof data.report_total === 'number' ? data.report_total : '?')
                + ' · 列 ' + (typeof data.report_shown === 'number' ? data.report_shown : (data.reports || []).length)),
          h('span', null, 'profile：' + (data.profile ? data.profile.split(/[\\/]/).pop() : '未知')),
          h('span', null, '生成：' + new Date(data.generatedAt).toLocaleString())),

        // 2026-11-29 E2: 待设计明细块，紧跟在统计行下面（点「其中待设计 N」才出现）
        designBlock,

        queue && !queue.error && (queue.items || []).length > 0 && h('div', {
          // 2026-11-29 E1: 210 装不下展开块（why + accept 常常四五行长句），放到 340。
          style: Object.assign({}, cardStyle, { maxHeight: 340, overflow: 'auto' }),
        },
          h('h4', { style: { margin: '0 0 5px', fontSize: 12, color: C.violet } },
            '待办 ' + queue.open + ' 条' + (queue.open > 30 ? '（列前 30）' : '') + ' · 点一行展开'),
          ...(queue.items || []).map((x) => {
            const isOpen = openId === x.id
            return h('div', { key: x.id, style: { borderBottom: '1px solid rgba(255,255,255,0.05)' } },
              h('div', {
                'data-wa-row': x.id,
                onClick: () => toggleItem(x.id),
                style: { display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 11, padding: '3px 0', cursor: 'pointer' },
              },
                h('span', { style: { color: isOpen ? C.cyan : C.muted, flex: 'none', fontSize: 9 } }, isOpen ? '▾' : '▸'),
                h('span', { style: { color: C.muted, minWidth: 48, fontFamily: 'ui-monospace,monospace', fontSize: 10 } },
                  String(x.id || '').slice(0, 8)),
                h('span', { style: { flex: 1, color: C.text, lineHeight: 1.45 } }, x.title),
                h('span', { style: { color: C.muted, fontSize: 10, whiteSpace: 'nowrap' } }, x.prio || x.status)),
              // ⚠️ 必须带 isOpen：detail 里还留着上一次的 id，收起后光靠 detail.id === x.id 判断会赖着不走。
              isOpen ? renderDetail(x) : null)
          })),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 10 } },
          ...data.endpoints.map((item) => h(LinkCard, { key: item.id, item }))),

        h('div', { style: Object.assign({}, cardStyle, { maxHeight: 170, overflow: 'auto' }) },
          h('h4', { style: { margin: '0 0 5px', fontSize: 12, color: C.violet } }, '当前 profile 插件'),
          ...data.plugins.map((p) => h('div', { key: p.name, style: { display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11, padding: '4px 0', color: C.muted } },
            h('strong', { style: { color: C.text, fontWeight: 500 } }, p.name),
            h('span', null, p.version || ''),
            h('span', null, p.description || '')))),

        h('div', { style: Object.assign({}, cardStyle, { maxHeight: 150, overflow: 'auto' }) },
          h('h4', { style: { margin: '0 0 4px', fontSize: 12, color: C.violet } }, '本地成果（动态扫描 reports/）'),
          // 2026-11-29 T1-3: 目录不存在时原来渲染成「0 条」，读的人当成「没有成果」。
          // 缺目录是读不到，不是零成果 —— 这里给红字和路径。
          data.reports_error
            ? h('div', { style: { color: C.red, fontSize: 11 } },
                'reports/ 目录不存在：' + data.reports_error.path + '（不是 0 条，是读不到）')
            : data.reports.map((report) => h(ReportRow, { key: report.path, report }))),

        h('div', { style: cardStyle },
          h('h4', { style: { margin: '0 0 5px', fontSize: 12, color: C.violet } },
            '日志' + (logList && typeof logList.count === 'number' ? '（' + logList.count + ' 个）' : '')),
          !logList
            ? h('div', { style: { color: C.muted, fontSize: 11 } }, '读取中…')
            : logList.error
              ? h('div', { style: { color: C.red, fontSize: 11 } }, '日志列表读不到：' + (logList.detail || logList.error))
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                  ...(logList.files || []).slice(0, 12).map((f) => h('div', {
                    key: f.file,
                    onClick: () => openLog(f.file),
                    style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11,
                             cursor: 'pointer', padding: '2px 0',
                             color: logOpen && logOpen.file === f.file ? C.text : C.muted },
                  },
                    h('span', null, f.file.split('/').pop()),
                    h('span', null, Math.round(f.size / 1024) + 'KB · ' + new Date(f.mtime).toLocaleTimeString()))),
                  h('div', { style: { fontSize: 10, color: C.muted, marginTop: 4 } }, '点一个看尾部 80 行'))),
          logOpen && h('div', { style: { marginTop: 6, borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 6 } },
            h('div', { style: { fontSize: 11, color: C.text, marginBottom: 3 } },
              logOpen.file + (logOpen.truncated ? '（只读尾部）' : '') + (logOpen.size ? ' · ' + Math.round(logOpen.size / 1024) + 'KB' : '')),
            logOpen.loading
              ? h('div', { style: { fontSize: 11, color: C.muted } }, '读取中…')
              : logOpen.error
                ? h('div', { style: { fontSize: 11, color: C.red } }, '读不到：' + (logOpen.detail || logOpen.error))
                : h('pre', { style: { margin: 0, fontSize: 10, lineHeight: 1.5, maxHeight: 240, overflow: 'auto',
                                       color: C.muted, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } },
                    (logOpen.lines || []).join('\n'))),

        h('p', { style: { margin: 0, color: C.muted, fontSize: 10, lineHeight: 1.6 } }, data.note))
    }

    return {
      inject: ['slots'],
      // 2026-11-29: 纯函数留个 node 侧入口 —— 验「多久以前」「变黄阈值」时不必开浏览器。
      __test: { ageHours, ageLabel, STALE_HOURS },
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'web-artifacts',
          order: 25,
          label: () => '成果总览',
        }, Panel))
      },
    }
  },
})

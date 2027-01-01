window.__ModuleLoader__.load({
  id: '@dafeiyu/ai-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useCallback } = React

    const C = {
      text: 'var(--dsw-alias-label-primary, #d9edf8)',
      muted: 'var(--dsw-alias-label-tertiary, #7e9bb0)',
      border: 'var(--dsw-alias-border-l2, rgba(120,210,255,.16))',
      panel: 'var(--dsw-alias-bg-layer-2, rgba(10,24,40,.68))',
      cyan: '#67e8f9',
      green: '#7ee7b0',
      gold: '#ffd166',
      red: '#ff8f9a',
      violet: '#b69cff',
    }
    const card = { border: '1px solid ' + C.border, borderRadius: 14, background: C.panel, padding: 14, minWidth: 0 }
    const btn = (active) => ({
      border: '1px solid ' + (active ? C.cyan : C.border),
      borderRadius: 8,
      background: active ? 'rgba(103,232,249,.12)' : 'transparent',
      color: active ? C.cyan : C.muted,
      padding: '4px 9px',
      fontSize: 11,
      cursor: 'pointer',
    })
    const Dot = ({ ok, busy }) => {
      const c = busy ? C.gold : ok ? C.green : C.red
      return h('span', { style: { display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: c, boxShadow: '0 0 8px ' + c, flex: '0 0 auto' } })
    }
    const Tag = ({ children, color }) => h('span', {
      style: { fontSize: 10, color: color || C.muted, border: '1px solid ' + C.border, borderRadius: 6, padding: '1px 5px', whiteSpace: 'nowrap' },
    }, children)
    const statusZh = { uia: '键鼠(UIA)', cdp: '调试口(CDP)', web: '网页(CDP)', cli: '命令行' }

    const api = async (path, opt) => {
      const res = await fetch(path, { cache: 'no-store', ...opt })
      const json = await res.json().catch(() => ({}))
      if (!res.ok && !json.error) throw new Error('HTTP ' + res.status)
      return json
    }

    function ChannelRow({ c }) {
      const st = c.state || {}
      return h('div', {
        style: { display: 'flex', gap: 10, alignItems: 'flex-start', padding: '7px 0', borderBottom: '1px solid ' + C.border },
      },
        h('div', { style: { paddingTop: 4 } }, h(Dot, { ok: st.ready })),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: 12, color: C.text, fontWeight: 600 } }, c.label),
            h(Tag, { color: C.cyan }, statusZh[c.transport] || c.transport),
            c.metered ? h(Tag, { color: C.gold }, '按量计费') : h(Tag, { color: C.green }, '免费'),
            !c.enabled ? h(Tag, { color: C.red }, '已停用') : null,
        c.login ? h(Tag, { color: c.login.state === 'ready' ? C.green : C.gold }, '登录：' + c.login.label) : null),
          h('div', { style: { fontSize: 11, color: st.ready ? C.muted : C.red, marginTop: 3, lineHeight: 1.55, wordBreak: 'break-all' } },
            (st.ready ? '✅ ' : '⛔ ') + (st.detail || '未探测')),
          st.hint ? h('div', { style: { fontSize: 10, color: C.muted, marginTop: 2, lineHeight: 1.5 } }, '提示：' + st.hint) : null,
          c.notes ? h('div', { style: { fontSize: 10, color: C.muted, marginTop: 2, lineHeight: 1.5, opacity: .8 } }, c.notes) : null),
        h('code', { style: { fontSize: 10, color: C.muted, flex: '0 0 auto' } }, c.id))
    }

    function Channels({ data, reload, busy }) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', fontSize: 11, color: C.muted } },
          h('span', null, '通道 ', h('strong', { style: { color: C.text, fontSize: 14 } }, data.counts.total)),
          h('span', null, '可用 ', h('strong', { style: { color: C.green, fontSize: 14 } }, data.counts.ready)),
          h('span', null, '免费 ' + data.counts.free + ' · 计费 ' + data.counts.metered),
          h('button', { onClick: reload, disabled: busy, style: btn(false) }, busy ? '探测中…' : '重新探测')),
        h('div', { style: card }, ...data.channels.map((c) => h(ChannelRow, { key: c.id, c }))),
        h('p', { style: { margin: 0, fontSize: 10, color: C.muted, lineHeight: 1.7 } },
          '加一个新 AI：往 clients/ 丢一个 xxx.client.mjs（桌面客户端用 makeWebClient，网页版用 makeWebAi），重启 dsh 就出现在这张表里 —— 宿主与设置页都不用改。'),
        h('p', { style: { margin: 0, fontSize: 10, color: C.muted, lineHeight: 1.7 } },
          '插件目录：' + data.pluginDir))
    }

    const LENSES = [
      ['harsh', '对抗'],
      ['fair', '中立'],
      ['build', '建设'],
      ['external', '外部盲评'],
    ]

    function Review({ channels }) {
      const [text, setText] = useState('')
      const [question, setQuestion] = useState('')
      const [lens, setLens] = useState('harsh')
      const [picked, setPicked] = useState([])
      const [busy, setBusy] = useState(false)
      const [out, setOut] = useState(null)
      const [err, setErr] = useState('')
      const usable = channels.filter((c) => c.state?.ready && c.capabilities?.review && !c.metered)

      useEffect(() => {
        if (!picked.length && usable.length) setPicked(usable.slice(0, 2).map((c) => c.id))
      }, [channels])

      const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))
      const run = async () => {
        if (!text.trim()) { setErr('先贴材料'); return }
        setBusy(true); setErr(''); setOut(null)
        try {
          const r = await api('/api/ai-bridge/review', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, question, lens, apps: picked }),
          })
          setOut(r)
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy(false) }
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: card },
          h('div', { style: { fontSize: 12, color: C.text, marginBottom: 6 } }, '把同一份材料发给多个模型，交叉出报告'),
          h('textarea', {
            value: text, onChange: (e) => setText(e.target.value),
            placeholder: '贴要评审的材料（代码 / 报告 / 结论 / 方案）…',
            style: {
              width: '100%', boxSizing: 'border-box', minHeight: 110, resize: 'vertical',
              background: 'rgba(0,0,0,.22)', color: C.text, border: '1px solid ' + C.border,
              borderRadius: 8, padding: 9, fontSize: 12, lineHeight: 1.6, fontFamily: 'inherit',
            },
          }),
          h('input', {
            value: question, onChange: (e) => setQuestion(e.target.value),
            placeholder: '要它们回答的问题（留空 = 默认审稿问题：哪里最脆弱、凭什么是证据）',
            style: {
              width: '100%', boxSizing: 'border-box', marginTop: 8,
              background: 'rgba(0,0,0,.22)', color: C.text, border: '1px solid ' + C.border,
              borderRadius: 8, padding: '7px 9px', fontSize: 12,
            },
          }),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { style: { fontSize: 11, color: C.muted } }, '立场'),
            ...LENSES.map(([k, v]) => h('button', { key: k, onClick: () => setLens(k), style: btn(lens === k) }, v))),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { style: { fontSize: 11, color: C.muted } }, '评审员'),
            usable.length
              ? usable.map((c) => h('button', { key: c.id, onClick: () => toggle(c.id), style: btn(picked.includes(c.id)) }, c.label))
              : h('span', { style: { fontSize: 11, color: C.red } }, '现在没有可用的免费评审通道')),
          h('div', { style: { marginTop: 10, display: 'flex', gap: 8, alignItems: 'center' } },
            h('button', { onClick: run, disabled: busy || !picked.length, style: btn(true) }, busy ? '评审中…（可能要几分钟）' : '跑一次评审'),
            err ? h('span', { style: { fontSize: 11, color: C.red } }, err) : null,
            out?.ok ? h('span', { style: { fontSize: 11, color: C.green } }, '报告已落盘') : null)),
        out?.ok
          ? h('div', { style: card },
              h('div', { style: { fontSize: 11, color: C.muted, marginBottom: 6, wordBreak: 'break-all' } }, '报告：' + out.dir),
              ...(out.results || []).map((r, i) => h('div', { key: i, style: { marginTop: 8, paddingTop: 8, borderTop: i ? '1px solid ' + C.border : 0 } },
                h('div', { style: { fontSize: 11, color: r.ok ? C.cyan : C.red, marginBottom: 4 } },
                  (r.app || r.label || ('评审员 ' + (i + 1))) + ' · ' + (r.ok ? ((r.text || '').length + ' 字 / ' + (r.seconds || 0) + 's') : (r.error || '失败'))),
                h('pre', {
                  style: { margin: 0, fontSize: 11, lineHeight: 1.7, color: C.text, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'inherit' },
                }, (r.text || '').slice(0, 4000)))))
          : null)
    }

    function Checkin() {
      const [sites, setSites] = useState([])
      const [rows, setRows] = useState([])
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try {
          const r = await api('/api/ai-bridge/checkin/sites')
          setSites(r.sites || [])
          const l = await api('/api/ai-bridge/checkin/last')
          setRows(l.rows || [])
        } catch (e) { setMsg(String(e?.message || e)) }
      }, [])
      useEffect(() => { load() }, [])
      const toggle = async (id, on) => {
        await api('/api/ai-bridge/checkin/sites', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: on ? 'enable' : 'disable', id }),
        })
        load()
      }
      const run = async (doIt) => {
        setBusy(true); setMsg('')
        try {
          const r = await api('/api/ai-bridge/checkin/run', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ doIt }),
          })
          setRows(r.rows || [])
          setMsg((doIt ? '已执行签到' : '只做了探测（没点）') + ' · ' + (r.seconds || 0) + 's · 结果在 ' + (r.dir || ''))
        } catch (e) { setMsg(String(e?.message || e)) } finally { setBusy(false) }
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: card },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: 12, color: C.text } }, '站点计划表'),
            h('button', { onClick: () => run(false), disabled: busy, style: btn(false) }, busy ? '跑…' : '探一次（不点）'),
            h('button', { onClick: () => run(true), disabled: busy, style: btn(true) }, '真签到'),
            h('button', { onClick: load, disabled: busy, style: btn(false) }, '刷新')),
          msg ? h('div', { style: { fontSize: 11, color: C.muted, marginTop: 6, wordBreak: 'break-all' } }, msg) : null,
          sites.length === 0 ? h('div', { style: { fontSize: 11, color: C.muted, marginTop: 8 } }, '还没有站点') :
            h('div', { style: { marginTop: 8 } }, ...sites.map((s) => h('div', {
              key: s.id,
              style: { display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0', borderBottom: '1px solid ' + C.border },
            },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontSize: 12, color: C.text } }, s.name || s.id),
                h('div', { style: { fontSize: 10, color: C.muted, wordBreak: 'break-all' } }, s.url)),
              h(Tag, { color: s.verified ? C.green : C.gold }, s.verified ? '已实测' : '未实测'),
              h('button', { onClick: () => toggle(s.id, !s.enabled), style: btn(!!s.enabled) }, s.enabled ? '已启用' : '已停用')))),
          h('p', { style: { margin: '10px 0 0', fontSize: 10, color: C.muted, lineHeight: 1.7 } },
            '加新站点：设置页没有入口就先改 state/checkin/sites.json（字段 id/name/url/doneRe/labelRe/enabled/verified），或调 POST /api/ai-bridge/checkin/sites {op:"add",site:{…}}。')),
        rows.length
          ? h('div', { style: card },
              h('div', { style: { fontSize: 11, color: C.cyan, marginBottom: 6 } }, '最近一次结果'),
              ...rows.map((r, i) => h('div', { key: i, style: { fontSize: 11, color: C.muted, padding: '3px 0', lineHeight: 1.6 } },
                (r.already ? '✅ 今天已签' : r.clicked ? '🖱 已点' : r.button ? '🔘 找到按钮' : '⚪ 未找到') + ' · ' + (r.name || r.id) + (r.title ? ' · ' + String(r.title).slice(0, 40) : ''))))
          : null)
    }

    function Login() {
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        setBusy(true)
        try { setData(await api('/api/ai-bridge/login/state')) }
        catch (e) { setMsg('探测失败：' + String(e?.message || e)) } finally { setBusy(false) }
      }, [])
      useEffect(() => { load() }, [])
      const open = async (id, mode = 'home') => {
        setMsg('正在打开 ' + id + ' …')
        try {
          const r = await api('/api/ai-bridge/login/open', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, mode }),
          })
          setMsg(r.ok ? ((r.reused ? '已聚焦现有标签' : '已新开标签页') + '，并把浏览器窗口提到前台；登完点「重新探测」') : '打开失败：' + (r.error || ''))
        } catch (e) { setMsg('打开失败：' + String(e?.message || e)) }
      }
      const colorOf = (s) => s === 'ready' ? C.green : s === 'need-login' ? C.gold : (s === 'offline' ? C.red : C.muted)
      const textOf = (s) => ({ ready: '已登录', 'need-login': '待登录', offline: '无调试口', 'no-tab': '未打开', unknown: '不确定' }[s] || s)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: card },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
            h('div', { style: { fontSize: 12, color: C.muted, lineHeight: 1.7 } },
              '登录态存在浏览器 profile 里，登录一次长期有效。这里只做「开标签 + 探状态」：不碰密码，也不重启浏览器。'),
            h('button', { onClick: load, disabled: busy, style: btn(false) }, busy ? '探测中…' : '重新探测')),
          data ? h('div', { style: { marginTop: 6, fontSize: 11, color: C.muted } },
            'CDP ' + data.port + (data.alive ? ' 在线' : ' 未监听') + ' · 可用 ' + data.counts.ready
            + ' · 待登录 ' + data.counts.needLogin + ' · 未打开 ' + data.counts.noTab) : null),
        msg ? h('div', { style: { fontSize: 11, color: C.gold } }, msg) : null,
        data ? data.sites.map((s) => h('div', { key: s.id, style: { ...card, padding: 10 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h(Dot, { ok: s.state === 'ready' }),
            h('span', { style: { fontSize: 13 } }, s.label),
            h('span', { style: { fontSize: 11, color: colorOf(s.state) } }, textOf(s.state)),
            h('span', { style: { flex: 1 } }),
            h('button', { onClick: () => open(s.id, 'home'), style: btn(false) }, '打开'),
            h('button', { onClick: () => open(s.id, 'login'), style: btn(s.state !== 'ready') }, '登录')),
          h('div', { style: { fontSize: 11, color: C.muted, marginTop: 4 } }, s.detail + ' · ' + s.url))) : null)
    }

    function Panel() {
      const [tab, setTab] = useState('channels')
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const load = useCallback(async () => {
        setBusy(true); setError('')
        try { setData(await api('/api/ai-bridge/status')) }
        catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }, [])
      useEffect(() => { load() }, [])

      if (error) return h('div', { style: { color: C.red, fontSize: 12, padding: 8 } },
        '加载失败：' + error, h('button', { onClick: load, style: { marginLeft: 8 } }, '重试'))
      if (!data) return h('div', { style: { color: C.muted, fontSize: 12, padding: 8 } }, '正在探测通道…')

      const TABS = [['channels', '通道'], ['login', '登录'], ['review', '多方评审'], ['checkin', '自动签到']]
      return h('div', { style: { color: C.text, display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', null,
          h('h3', { style: { margin: 0, fontSize: 17 } }, 'AI 互联'),
          h('p', { style: { margin: '5px 0 0', color: C.muted, fontSize: 12, lineHeight: 1.6 } },
            '把本机 AI 客户端（豆包 / WorkBuddy / 网页版）收成统一通道：同一份材料多方交叉评审，签到一处管理。操控走键鼠或调试口，本身不烧 token。')),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          ...TABS.map(([k, v]) => h('button', { key: k, onClick: () => setTab(k), style: btn(tab === k) }, v))),
        tab === 'channels' ? h(Channels, { data, reload: load, busy }) : null,
        tab === 'login' ? h(Login, null) : null,
        tab === 'review' ? h(Review, { channels: data.channels }) : null,
        tab === 'checkin' ? h(Checkin, null) : null)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'ai-bridge',
          order: 27,
          label: () => 'AI 互联',
        }, Panel))
      },
    }
  },
})

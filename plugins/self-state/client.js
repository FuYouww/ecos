window.__ModuleLoader__.load({
  id: '@dafeiyu/self-state',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const palette = {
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
    const card = {
      border: '1px solid ' + palette.border,
      borderRadius: 14,
      background: palette.panel,
      padding: 14,
      minWidth: 0,
    }
    const statusColor = (s) => (s === 'ok' ? palette.green : s === 'warn' ? palette.gold : palette.red)

    function Dot({ status }) {
      const c = statusColor(status)
      return h('span', { style: { display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: c, boxShadow: '0 0 8px ' + c } })
    }
    function Bar({ score }) {
      const c = score >= 95 ? palette.green : score >= 70 ? palette.gold : palette.red
      return h('div', { style: { height: 4, borderRadius: 2, background: 'rgba(120,210,255,.14)', overflow: 'hidden', marginTop: 8 } },
        h('div', { style: { width: Math.max(2, score) + '%', height: '100%', background: c } }))
    }
    function LayerCard({ layer }) {
      const [open, setOpen] = useState(false)
      const failing = layer.checks.filter((c) => !c.ok)
      return h('div', { style: card },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
            h(Dot, { status: layer.status }),
            h('strong', { style: { fontSize: 13, color: palette.text, fontWeight: 600 } }, layer.name)),
          h('span', { style: { fontSize: 12, color: statusColor(layer.status) } }, layer.score)),
        h(Bar, { score: layer.score }),
        h('div', { style: { marginTop: 8, fontSize: 11, color: palette.muted, lineHeight: 1.65 } }, layer.note),
        h('button', {
          onClick: () => setOpen(!open),
          style: { marginTop: 8, border: 0, background: 'transparent', color: palette.cyan, fontSize: 11, cursor: 'pointer', padding: 0 },
        }, open ? '收起检查项 (' + layer.passed + '/' + layer.total + ')' : '展开检查项 (' + layer.passed + '/' + layer.total + ')'),
        open
          ? h('div', { style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 } },
              ...layer.checks.map((c, i) => h('div', { key: i, style: { fontSize: 11, color: c.ok ? palette.muted : palette.red, lineHeight: 1.5 } },
                (c.ok ? '✓ ' : '✗ ') + c.label + (c.detail ? ' · ' + c.detail : ''))))
          : (failing.length
            ? h('div', { style: { marginTop: 6, fontSize: 11, color: palette.red } }, '失败：' + failing.map((c) => c.label).join('；'))
            : null))
    }

    function Panel() {
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      async function load() {
        setBusy(true); setError('')
        try {
          const res = await fetch('/api/self-state', { cache: 'no-store' })
          const json = await res.json()
          if (!res.ok) throw new Error(json.error || '读取失败')
          setData(json)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      useEffect(() => { load() }, [])
      if (error) return h('div', { style: { color: palette.red, fontSize: 12, padding: 8 } }, '加载失败：' + error, h('button', { onClick: load, style: { marginLeft: 8 } }, '重试'))
      if (!data) return h('div', { style: { color: palette.muted, fontSize: 12, padding: 8 } }, busy ? '正在汇总…' : '正在读取…')

      return h('div', { style: { color: palette.text, display: 'flex', flexDirection: 'column', gap: 14 } },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' } },
          h('div', null,
            h('h3', { style: { margin: 0, fontSize: 17 } }, '自我状态总览'),
            h('p', { style: { margin: '5px 0 0', color: palette.muted, fontSize: 12, lineHeight: 1.6 } },
              '把规则、人格、记忆、元认知、主动性、工程基线、运行时收成一份只读快照。分数是工程健康度，不是"像人的程度"。')),
          h('button', { onClick: load, disabled: busy, style: { border: '1px solid ' + palette.border, borderRadius: 8, background: 'transparent', color: palette.cyan, padding: '4px 9px', fontSize: 11, cursor: 'pointer' } }, busy ? '刷新中…' : '刷新')),

        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 11, color: palette.muted, alignItems: 'center' } },
          h('span', null, '健康度 ', h('strong', { style: { color: data.overall >= 85 ? palette.green : palette.gold, fontSize: 15 } }, data.overall + ' / ' + data.grade)),
          h('span', null, '缺口 ' + data.counters.confusions + '（open ' + data.counters.confusionsOpen + '）'),
          h('span', null, '校准 ' + data.counters.calibrations + ' 条'),
          h('span', null, '影子候选 ' + data.counters.proactivity + ' / 会说 ' + data.counters.proactivitySpeak),
          h('span', null, '报告 ' + data.autobiography.reports + ' 份 · 跨度 ' + data.autobiography.spanDays + ' 天'),
          h('span', null, '生成 ' + new Date(data.generatedAt).toLocaleString())),

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 } },
          ...data.layers.map((l) => h(LayerCard, { key: l.id, layer: l }))),

        h('div', { style: card },
          h('h4', { style: { margin: '0 0 6px', fontSize: 12, color: palette.red } }, '天花板（写死，不许被分数掩盖）'),
          ...data.limits.map((l, i) => h('div', { key: i, style: { fontSize: 11, color: palette.muted, padding: '3px 0', lineHeight: 1.6 } },
            h('strong', { style: { color: palette.text, fontWeight: 500 } }, l.item), ' — ', l.why))),

        h('div', { style: card },
          h('h4', { style: { margin: '0 0 6px', fontSize: 12, color: palette.violet } }, '时间线（自传的下限）'),
          ...data.autobiography.latest.map((r) => h('div', { key: r.path, style: { display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 11, color: palette.muted, padding: '3px 0' } },
            h('span', { style: { wordBreak: 'break-all' } }, r.path),
            h('span', { style: { whiteSpace: 'nowrap' } }, new Date(r.mtime).toLocaleDateString()))),
          h('p', { style: { margin: '6px 0 0', color: palette.muted, fontSize: 10, lineHeight: 1.6 } }, data.autobiography.note)),

        h('p', { style: { margin: 0, color: palette.muted, fontSize: 10, lineHeight: 1.6 } }, data.note))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'self-state',
          order: 26,
          label: () => '自我状态',
        }, Panel))
      },
    }
  },
})

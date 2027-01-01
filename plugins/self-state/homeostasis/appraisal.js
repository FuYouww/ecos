// 事件评估器 EventAppraisor（OCC 1988 精简版）
// 职责边界（共识 §7.4 / 公理 B）：只做"可持久化的状态落点"，
// 细粒度语义评估留给 LLM 推理；Appraisor 不读原文、不生成语言。

import { clamp, getDrive } from './state.js'

const VALENCE_GAIN = 0.5 // 事件效价 → mood.valence 的增益
const AROUSAL_GAIN = 0.4 // 事件强度 → mood.arousal 的增益

// event: { source, valenceHint:[-1,1], importance:[0,1], targetDrives?:string[] }
// 返回: { moodDelta:{valence,arousal}, driveDeltas:[{name,delta}] }
export function appraise(event, state) {
  const v = clamp(typeof event?.valenceHint === 'number' ? event.valenceHint : 0, -1, 1)
  const imp = clamp(typeof event?.importance === 'number' ? event.importance : 0.5, 0, 1)

  // mood 脉冲：效价决定方向，强度放大
  const moodDelta = {
    valence: v * VALENCE_GAIN * imp,
    arousal: Math.abs(v) * AROUSAL_GAIN * imp + (imp > 0.7 ? 0.1 : 0),
  }

  // 驱动增量：正价事件满足驱动（向 setpoint 上方靠近），负价削弱
  const driveDeltas = []
  const targets =
    Array.isArray(event?.targetDrives) && event.targetDrives.length
      ? event.targetDrives
      : ['social', 'curiosity']
  for (const name of targets) {
    if (!getDrive(state, name)) continue
    const satisfy = v >= 0 ? 0.15 : -0.10
    driveDeltas.push({ name, delta: satisfy * imp })
  }
  return { moodDelta, driveDeltas }
}

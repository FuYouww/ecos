// 进程内异步互斥锁 + 跨进程兜底用的单一实例。
// 共识 §3.1.2：self/state.md 读写锁、R2 重连协程锁共用同一把锁，
// 保证"重连期间自我不丢"且与状态读写互斥。

export class Mutex {
  #locked = false
  #queue = []

  async acquire() {
    if (!this.#locked) {
      this.#locked = true
      return () => this.#release()
    }
    return new Promise((resolve) => this.#queue.push(resolve))
  }

  #release() {
    const next = this.#queue.shift()
    if (next) next(() => this.#release())
    else this.#locked = false
  }
}

// 单例：整个进程共享，保证 state 读写与重连互斥
export const selfStateMutex = new Mutex()

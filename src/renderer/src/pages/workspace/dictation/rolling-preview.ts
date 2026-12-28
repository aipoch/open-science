// The final transcript uses the original recording. Only the temporary preview is windowed.
const rate = 16000
const frame = rate / 50
function isVoiced(pcm: Int16Array, start: number): boolean {
  let energy = 0
  for (let i = start; i < start + frame; i++) energy += pcm[i] * pcm[i]
  return energy / frame > (0.002 * 32768) ** 2
}

export function createRollingPreview(
  recognize: (pcm: Int16Array) => Promise<string>,
  display: (text: string) => void,
  unavailable: () => void
): { append(chunk: Int16Array): void; stop(): void } {
  const audio = new Int16Array(60 * rate)
  let written = 0
  let start = 0
  let attempted = 0
  let prefix = ''
  let busy = false
  let stopped = false

  async function update(): Promise<void> {
    if (busy || stopped) return
    busy = true
    try {
      while (!stopped && written - attempted >= rate / 2 && written - start >= rate) {
        const limit = Math.min(written, start + 8 * rate)
        let end = limit
        let voiced = 0
        let quiet = 0
        for (let i = start; i + frame <= limit; i += frame) {
          if (isVoiced(audio, i)) {
            voiced += frame
            quiet = 0
          } else quiet += frame
          if (i - start >= 4 * rate && quiet >= rate * 0.3) {
            end = i + frame
            break
          }
        }
        const seal = end < limit || end - start === 8 * rate
        attempted = end
        const text = voiced >= rate / 12 ? (await recognize(audio.subarray(start, end))).trim() : ''
        if (stopped) return
        const joined =
          prefix && text && /[a-z0-9.!?]$/i.test(prefix) && /^[a-z0-9]/i.test(text)
            ? prefix + ' ' + text
            : prefix + text
        display(joined)
        if (seal) {
          prefix = joined
          start = end
        }
      }
    } catch {
      // Preview is best effort. Final recognition still receives every recorded sample.
      if (!stopped) unavailable()
      stopped = true
    } finally {
      busy = false
    }
  }
  return {
    append(chunk) {
      if (stopped) return
      const portion = chunk.subarray(0, audio.length - written)
      audio.set(portion, written)
      written += portion.length
      void update()
    },
    stop() {
      stopped = true
    }
  }
}

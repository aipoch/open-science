import type { CDPSession } from 'playwright-core'
import type { BrowserEvent } from '../../shared/browser-event'
import { browserAddress } from '../../shared/browser-navigation'

// The media tap lives in an isolated Chromium world. It can only send one
// fixed-size signed PCM block. It has no access to the host or its clipboard.
// captureStream respects the browser's origin and protected-media policies.
export async function captureMedia(
  cdp: CDPSession,
  tab: { origin?: string; visible: boolean; resource?: unknown },
  canSendAudio: () => boolean,
  send: (event: BrowserEvent) => void
): Promise<void> {
  const worldName = 'open-science-media'
  await cdp.send('Runtime.enable')
  await cdp.send('Runtime.addBinding', { name: 'sendAudioBlock', executionContextName: worldName })
  // Middle and modified links create orphan targets in headless Chromium
  // (no opener and no popup event). Route these before the default action.
  await cdp.send('Runtime.addBinding', {
    name: 'openModifiedLink',
    executionContextName: worldName
  })
  cdp.on('Runtime.bindingCalled', ({ name, payload }) => {
    if (name === 'openModifiedLink') {
      const url = browserAddress(payload.slice(1))?.href
      if (url && tab.origin && url.startsWith(tab.origin + '/')) return
      if (url && tab.visible) send({ type: 'new-tab', url, background: payload[0] === 'b' })
      return
    }
    if (name !== 'sendAudioBlock' || payload.length !== 2732 || !tab.visible || !canSendAudio())
      return
    send({ type: 'audio', data: payload })
  })
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    worldName,
    source: `
    (() => {
      function modified(e) {
        if (!e.isTrusted || e.defaultPrevented || (e.button!==1 && !(e.button===0 && (e.metaKey || e.ctrlKey)))) return
        const anchor=e.composedPath().find(el=>el instanceof HTMLAnchorElement)
        if(!anchor || anchor.hasAttribute('download') || !['https:','http:'].includes(anchor.protocol) || anchor.username || anchor.password) return
        if(${Boolean(tab.resource)} && anchor.origin===location.origin)return
        e.preventDefault()
        openModifiedLink((e.shiftKey?'f':'b') + anchor.href)
      }
      window.addEventListener('click',modified)
      window.addEventListener('auxclick',modified)
      let context, worklet
      const active = new WeakMap()
      async function loadTap() {
        if(!context.audioWorklet) return false
        const processor = 'registerProcessor("preview-audio",class extends AudioWorkletProcessor {' +
          'constructor(){super();this.block=new Float32Array(1024);this.index=0}' +
          'process(inputs){const input=inputs[0][0];if(input)for(const sample of input){' +
          'this.block[this.index++]=sample;if(this.index===1024){this.port.postMessage(this.block);this.index=0}}return false}})'
        const url=URL.createObjectURL(new Blob([processor],{type:'text/javascript'}))
        try { await context.audioWorklet.addModule(url); return true }
        catch { return false } finally { URL.revokeObjectURL(url) }
      }
      document.addEventListener('playing', async event => {
        const media = event.target
        if (!(media instanceof HTMLMediaElement) || active.has(media)) return
        let stream, source, tap
        const stop = () => {
          active.delete(media)
          source?.disconnect()
          tap?.disconnect()
          tap?.port?.close()
          for (const track of stream.getTracks()) track.stop()
          media.removeEventListener('pause',stop)
          media.removeEventListener('emptied',stop)
        }
        const post = samples => {
          if (active.get(media)!==stop || media.paused || media.muted || !media.volume) return
          const pcm = new Int16Array(1024)
          for(let i=0;i<pcm.length;i++)
            pcm[i]=Math.max(-1,Math.min(1,samples[i]*media.volume))*32767
          sendAudioBlock(btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))))
        }
        try {
          stream = media.captureStream()
          if (!stream.getAudioTracks().length) return stop()
          active.set(media,stop)
          media.addEventListener('pause',stop)
          media.addEventListener('emptied',stop)
          context ??= new AudioContext({sampleRate:24000})
          context.resume().catch(()=>{})
          worklet ??= loadTap()
          const supported = await worklet
          if (active.get(media)!==stop) return
          source = context.createMediaStreamSource(stream)
          if (supported) {
            tap = new AudioWorkletNode(context,'preview-audio',{channelCount:1,channelCountMode:'explicit'})
            tap.port.onmessage = e => post(e.data)
          } else {
            // Plain HTTP and sites blocking blob modules lack an available AudioWorklet.
            tap = context.createScriptProcessor(1024,1,1)
            tap.onaudioprocess = e => post(e.inputBuffer.getChannelData(0))
          }
          source.connect(tap)
          tap.connect(context.destination)
        } catch { if(stream && active.get(media)===stop) stop() }
      },true)
    })()
  `
  })
}

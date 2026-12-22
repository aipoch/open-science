export const browserApplicationHeader = 'x-open-science-application'
// Offline scene players use nested srcdoc workspaces and load embedded assets through blob URLs.
export const scenePlayerPolicy =
  "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'; frame-src about:"

export const scenePreviewHeader = 'x-open-science-scene-video'

// Only this inner document is replaced with authored HTML.
const introductionDocument = `<!doctype html><meta charset="utf-8"><script>
(() => {
  const channel = new MessageChannel();
  const port = channel.port1;
  let initialized = false;
  port.onmessage = ({ data }) => {
    if (!initialized && Array.isArray(data.parts)) {
      initialized = true;
      document.open();
      const urls = new Map();
      const destinations = new Map();
      const html = data.parts.map(part => {
        if (typeof part === 'string') return part;
        if (!urls.has(part)) {
          const url = URL.createObjectURL(part.blob);
          urls.set(part, url);
          destinations.set(url, part.destination);
        }
        return 'src="' + urls.get(part) + '"';
      }).join('');
      const send = port.postMessage.bind(port);
      // An out-of-process frame can own the entire native drag. Capture its
      // browser FileList before authored scripts run, through the private port.
      // Never accept a path, a synthetic event, or a request from page script.
      const nativeGetter = (prototype, name) =>
        Function.call.bind(Object.getOwnPropertyDescriptor(prototype, name).get);
      const transferOf = nativeGetter(DragEvent.prototype, 'dataTransfer');
      const filesOf = nativeGetter(DataTransfer.prototype, 'files');
      const typesOf = nativeGetter(DataTransfer.prototype, 'types');
      const itemsOf = nativeGetter(DataTransfer.prototype, 'items');
      const itemCount = nativeGetter(DataTransferItemList.prototype, 'length');
      const entryOf = DataTransferItem.prototype.webkitGetAsEntry &&
        Function.call.bind(DataTransferItem.prototype.webkitGetAsEntry);
      const includes = Function.call.bind(Array.prototype.includes);
      const stop = Function.call.bind(Event.prototype.stopImmediatePropagation);
      const prevent = Function.call.bind(Event.prototype.preventDefault);
      for (const phase of ['dragenter', 'dragover', 'dragleave', 'drop']) {
        window.addEventListener(phase, event => {
          if (!event.isTrusted) return;
          const transfer = transferOf(event);
          const types = transfer && typesOf(transfer);
          if (!types || !includes(types, 'Files')) return;
          stop(event);
          prevent(event);
          if (phase !== 'drop') {
            send({ phase, types });
            return;
          }
          const items = itemsOf(transfer);
          let folder = false;
          for (let i = 0; i < itemCount(items); i++) {
            if (entryOf?.(items[i])?.isDirectory) folder = true;
          }
          send({ phase, types, folder, files: filesOf(transfer) });
        }, true);
      }
      const imageDestination = image => {
        if (image.tagName !== 'IMG' || !image.naturalWidth || image.closest('a,button,[role="button"]')) return;
        return destinations.get(image.currentSrc);
      };
      document.addEventListener('load', event => {
        const image = event.target;
        if (!imageDestination(image)) return;
        image.tabIndex = 0;
        image.style.cursor = 'pointer';
        image.setAttribute('role', 'link');
      }, true);
      document.addEventListener('keydown', event => {
        if (!event.isTrusted || event.key !== 'Enter' || event.repeat) return;
        const destination = imageDestination(event.target);
        if (destination) {
          event.preventDefault();
          send(destination);
        }
      }, true);
      document.addEventListener('click', event => {
        const anchor = event.target.closest?.('a[href]');
        const href = anchor ? anchor.getAttribute('href') : imageDestination(event.target);
        if (!href) return;
        event.preventDefault();
        // A relative fragment in srcdoc otherwise resolves against the embedding URL.
        if (href.startsWith('#')) {
          location.hash = href;
          return;
        }
        if (event.isTrusted) send(href);
      }, true);
      document.write(html);
      document.close();
    }
  };
  parent.postMessage(null, '*', [channel.port2]);
})();
</script>`

// Keep the response CSP on a fixed parent. Its frame-src 'none' permits inline srcdoc
// but blocks the child's own URL navigations, including script and refresh redirects.
export const htmlDraftFrameDocument = Buffer.from(`<!doctype html><meta charset="utf-8">
<style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0}</style>
<script>
(() => {
  function ready(event) {
    if (event.source !== frames[0] || event.ports.length !== 1) return;
    removeEventListener('message', ready);
    parent.postMessage({ htmlDraftFrame: location.hash.slice(1) }, '*', [event.ports[0]]);
  }
  addEventListener('message', ready);
})();
</script>
<iframe title="introduction.html" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${introductionDocument
  .replaceAll('&', '&amp;')
  .replaceAll('"', '&quot;')}"></iframe>`)

// This adapter is installed only on an isolated browser profile. The shared HTTP route
// remains sandboxed, including direct visits from an authenticated Web client.
export async function serveBrowserApplication(
  request: Request,
  binding: { origin: string; applicationId: string; resourceId: string },
  fetchPreview: (request: Request) => Promise<Response>
): Promise<Response> {
  const missing = (): Response => new Response(null, { status: 404 })
  const url = new URL(request.url)
  if (
    !['GET', 'HEAD'].includes(request.method) ||
    url.username ||
    url.password ||
    url.protocol + '//' + url.host !== binding.origin ||
    !/^[a-f0-9]{64}$/.test(binding.applicationId) ||
    !/^[a-z0-9-]+$/.test(binding.resourceId)
  )
    return missing()
  const headers = new Headers()
  const range = request.headers.get('range')
  if (range) headers.set('range', range)
  const response = await fetchPreview(
    new Request('open-science-preview://' + binding.resourceId + url.pathname + url.search, {
      method: request.method,
      headers,
      signal: request.signal
    })
  )
  if (!response.ok || response.headers.get(browserApplicationHeader) !== binding.applicationId) {
    await response.body?.cancel()
    return missing()
  }
  const outgoing = new Headers({
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-origin'
  })
  for (const name of [
    'content-type',
    'content-length',
    'cache-control',
    'x-content-type-options',
    'accept-ranges',
    'content-range'
  ]) {
    const value = response.headers.get(name)
    if (value) outgoing.set(name, value)
  }
  return new Response(response.body, { status: response.status, headers: outgoing })
}

// Installed in an isolated world. No bridge object, resource handle, token or
// application API is exposed to the authored page. Do not start a navigation
// for a package selection: the document must remain interactive on return.
export function observeApplication(prefix: string, introduction: boolean): string {
  return String.raw`(() => {
   if(window!==top)return
   const send=value=>console.info(${JSON.stringify(prefix)}+value)
   window.navigation?.addEventListener('currententrychange',event=>{
     if(event.navigationType==='push')send('branch')
   })
   function chapter(event){
     if (!event.isTrusted || event.defaultPrevented || event.button>1) return
     const anchor=event.composedPath().find(el=>el instanceof HTMLAnchorElement)
     if(!anchor || !anchor.href.startsWith(location.protocol+'//'+location.host+'/') || anchor.hasAttribute('download'))return
     const modified=event.metaKey||event.ctrlKey||event.button===1
     if(!modified && anchor.target.toLowerCase()!=='_blank')return
     event.preventDefault()
     send((modified&&!event.shiftKey?'background:':'chapter:')+anchor.pathname+anchor.search+anchor.hash)
   }
   window.addEventListener('click',chapter)
   window.addEventListener('auxclick',chapter)
   function film(duration) {
     if (!document.querySelector('meta[name="open-science-research-video"][content="1"]')) return
     send('film:'+(Number(duration)||0))
   }
   window.addEventListener('message',e=>{
     if(e.source===window && e.data?.type==='open-science-research-video-ready')film(e.data.duration)
   })
   const ready=()=>film(document.querySelector('#controls input[type=range]')?.max)
   if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready)
   else ready()
   if(!${introduction})return
   const imageLink = image => image.tagName === 'IMG' && image.naturalWidth &&
       !image.closest('a,button,[role=button]') && image.getAttribute('data-package-link')
   function prepare(image){
     if(!imageLink(image))return
     image.tabIndex=0
     image.style.cursor='pointer'
     image.setAttribute('role','link')
   }
   document.addEventListener('load',e=>prepare(e.target),true)
   for(const image of document.images)prepare(image)
   function activate(event) {
     if ((event.type==='keydown' && (event.key!=='Enter'||event.repeat))) return
     const anchor=event.target.closest?.('a[href]')
     const value=anchor?anchor.getAttribute('href'):imageLink(event.target)
     if(!value || !/^(?:\.\/)?(?:attachment\/)?(?:[^\/:?#]+|\.resources\/[^/]+\/[^/]+)$/.test(value)) return
     event.preventDefault()
     if(event.isTrusted)send('link:'+value)
   }
   document.addEventListener('click',activate,true)
   document.addEventListener('keydown',activate,true)

 })()`
}

export function applicationMessage(
  prefix: string,
  message: string
):
  | { type: 'branch' }
  | { type: 'chapter'; path: string; background: boolean }
  | { type: 'attachment'; destination: string }
  | { type: 'film-ready'; duration?: number }
  | undefined {
  if (message.length > 8192 || !message.startsWith(prefix)) return
  const data = message.slice(prefix.length)
  if (data === 'branch') return { type: 'branch' }
  if (data.startsWith('chapter:/') || data.startsWith('background:/'))
    return {
      type: 'chapter',
      path: data.slice(data.indexOf(':') + 1),
      background: data.startsWith('background:')
    }
  if (data.startsWith('link:')) return { type: 'attachment', destination: data.slice(5) }
  if (!data.startsWith('film:')) return
  const duration = Number(data.slice(5))
  return { type: 'film-ready', duration: duration > 0 && duration <= 3600 ? duration : undefined }
}

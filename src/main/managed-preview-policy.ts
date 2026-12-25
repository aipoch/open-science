import { INTRODUCTION_ASSET_READ_CONCURRENCY } from '../shared/introduction-assets'
import {
  introductionAssetPath,
  introductionBootstrap,
  INTRODUCTION_PROTOCOL
} from '../shared/introduction-bootstrap'

// Offline scene players use nested srcdoc workspaces and load embedded assets through blob URLs.
export const scenePlayerPolicy =
  "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'; frame-src about:"

export const scenePreviewHeader = 'x-open-science-scene-video'

export const browserApplicationHeader = 'x-open-science-application'
// Both introduction transports keep the same viewport and layout rules.
const imageLifecycle = `  const placeholders = new WeakMap();
  // Typed OM preserves auto and percentages, including stylesheet rules and HTML hints.
  const placeholderFor = image => {
    const style = image.computedStyleMap?.();
    if (!style) return;
    const autoWidth = String(style.get('width')) === 'auto';
    const autoHeight = String(style.get('height')) === 'auto';
    const needsRatio = (autoWidth || autoHeight) && String(style.get('aspect-ratio')) === 'auto';
    if (!needsRatio && !(autoWidth && autoHeight)) return;
    // Start with the default replaced-element size until the first decode supplies a ratio.
    const width = image.naturalWidth || 300;
    const height = image.naturalHeight || 150;
    return () => {
      const saved = [];
      const set = (name, value) => {
        saved.push([name, image.style.getPropertyValue(name), image.style.getPropertyPriority(name)]);
        image.style.setProperty(name, value);
      };
      if (autoWidth && autoHeight) set('width', width + 'px');
      if (needsRatio) set('aspect-ratio', width + ' / ' + height);
      placeholders.set(image, () => {
        for (const args of saved) image.style.setProperty(...args);
      });
    };
  };
  const releaseImage = id => {
    const image = imageById.get(id);
    const url = urls.get(id);
    if (url) {
      if (!placeholders.has(image)) placeholderFor(image)?.();
      URL.revokeObjectURL(url);
      destinations?.delete(url);
      urls.delete(id);
      image.removeAttribute('src');
    }
    const requestId = requested.get(id);
    if (requested.delete(id)) send({ type: 'package-image-release', id, requestId });
  };
  const requestImage = id => {
    if (!imageById.has(id) || requested.has(id)) return;
    const requestId = ++nextRequestId;
    requested.set(id, requestId);
    send({ type: 'package-image-request', id, requestId });
  };
`
const imageObserver = `      const images = () => Array.from(document.querySelectorAll('img[data-open-science-image-id]'));
      const observer = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(entries => {
            for (const entry of entries) {
              const id = entry.target.dataset.openScienceImageId;
              if (!id) continue;
              if (entry.isIntersecting) requestImage(id);
              else releaseImage(id);
            }
          }, { rootMargin: '256px' })
        : undefined;
      const observeImages = () => {
        const elements = images();
        if (!elements.length) return;
        // An inline img without src lays out as alt text. Give it a box before
        // measuring CSS, with the same baseline as a decoded image. Author rules win.
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(':where(img[data-open-science-image-id]:not([src])){display:inline-block;overflow:hidden}');
        document.adoptedStyleSheets.push(sheet);
        // Batch reads before writes, including images skipped during a fast scroll.
        for (const reserve of elements.map(placeholderFor)) reserve?.();
        for (const image of elements) {
          const id = image.dataset.openScienceImageId;
          if ((targets && !targets.has(id)) || imageById.has(id)) continue;
          imageById.set(id, image);
          if (observer) observer.observe(image);
          else requestImage(id);
        }
      };
`
const restoreImageLayout = `        const restore = placeholders.get(image);
        if (restore && urls.get(image.dataset.openScienceImageId) === image.currentSrc) {
          // Track the following content. An image can resize inside a fixed-height
          // figure without moving the reader's position at all.
          let block = image;
          while (block && !block.nextElementSibling) block = block.parentElement;
          const anchor = block?.nextElementSibling;
          const top = scrollY > 0 && anchor ? anchor.getBoundingClientRect().top : undefined;
          restore();
          placeholders.delete(image);
          if (top !== undefined && top < innerHeight) {
            const delta = anchor.getBoundingClientRect().top - top;
            if (Math.abs(delta) >= 1) scrollBy({ top: delta, behavior: 'instant' });
          }
        }
`

// Desktop business images have separate leases per visible element. Map their live
// blob URLs into the same trusted navigation path as other introduction links.
const bindIntroductionImages = `(port, parts, destinations) => {
  const targets = new Map();
  for (const part of parts) {
    if (part.id) targets.set(part.id, part.destination);
  }
  if (!targets.size) return;
  const imageById = new Map();
  const urls = new Map();
  const requested = new Map();
  let nextRequestId = 0;
  const send = port.postMessage.bind(port);
  ${imageLifecycle}
  ${imageObserver}
  port.addEventListener('message', ({ data }) => {
    if (!data?.requestId || requested.get(data.id) !== data.requestId) return;
    if (data.type === 'package-image-response' && data.blob instanceof Blob) {
      if (urls.has(data.id)) return;
      const url = URL.createObjectURL(data.blob);
      urls.set(data.id, url);
      destinations.set(url, targets.get(data.id));
      imageById.get(data.id).src = url;
    } else if (data.type === 'package-image-error') {
      requested.delete(data.id);
    }
  });
  window.addEventListener('pagehide', event => {
    if (!event.isTrusted) return;
    observer?.disconnect();
    // The outer preview can outlive this document, including pending reads.
    for (const [id, requestId] of requested) send({ type: 'package-image-release', id, requestId });
    requested.clear();
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  }, { once: true });
  document.addEventListener('load', event => {
    const image = event.target;
    ${restoreImageLayout}
  }, true);
  return observeImages;
}`

// Only this inner document is replaced with authored HTML.
const introductionDocument = `<!doctype html><meta charset="utf-8"><script>
(() => {
  const channel = new MessageChannel();
  const port = channel.port1;
  port.onmessage = ({data}) => {
    if (Array.isArray(data.parts)) (${introductionBootstrap})(port, data.parts, false, data.nonce, ${bindIntroductionImages});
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
    if (event.origin !== 'null' || event.source !== frames[0] || event.ports.length !== 1) return;
    removeEventListener('message', ready);
    parent.postMessage({ htmlDraftFrame: location.hash.slice(1), ...${JSON.stringify(INTRODUCTION_PROTOCOL)} }, '*', [event.ports[0]]);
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

// The page gets only the two public Introduction APIs. Paths are resolved against
// the selected revision by the renderer, never against the host filesystem.
const directoryApi = String.raw`(() => {
  const pathOf = (${introductionAssetPath.toString()})
  const lookup = image => {
    const cache = new Map()
    return async src => {
      const path = pathOf(src)
      if(!path)throw Error('INTRODUCTION_ASSET_UNAVAILABLE')
      if(cache.has(path))return cache.get(path)
      const request = new Promise((resolve,reject)=>{
        const channel = new MessageChannel()
        channel.port1.onmessage = ({data})=>{
          channel.port1.close()
          if(data===undefined)reject(Error('INTRODUCTION_ASSET_UNAVAILABLE'))
          else resolve(data)
        }
        window.postMessage({type:'introduction-asset',path,image},'*',[channel.port2])
      })
      cache.set(path,request)
      try{return await request} catch(error){cache.delete(path);throw error}
    }
  }
  Object.defineProperty(window,'introduction',{value:Object.freeze({getAssetText:lookup(false),getAssetUrl:lookup(true)})})
})()`

// Blobs must be created in the guest origin. Create media URLs before CSS, and
// finish all static dependencies before parsing the first authored script.
const directoryDocument = String.raw`
  const pending = new Map(), urls = new Map()
  let serial = 0
  function read(path){
    return new Promise((resolve,reject)=>{
      if(++serial>20001)return reject() // manifest, 10k dependencies and 10k script lookups
      const id = 'asset-'+serial
      const requestId=crypto.getRandomValues(new Uint32Array(1))[0] || 1
      const timeout=setTimeout(()=>{pending.delete(id);reject()}, 60000)
      pending.set(id,{requestId,resolve,reject,timeout,parts:[]})
      send('asset:'+id+':'+requestId+':'+path)
    })
  }
  function receive({source,data}){
    if(source!==window || data?.type!=='image-chunk')return
    const task=pending.get(data.id)
    if(!task || task.requestId!==data.requestId)return
    if(!data.data || data.last)clearTimeout(task.timeout)
    if(!data.data){pending.delete(data.id);task.reject();return}
    task.parts.push(Uint8Array.from(atob(data.data),c=>c.charCodeAt(0)))
    if(!data.last)return
    pending.delete(data.id)
    task.resolve(new Blob(task.parts,{type:data.mime}))
  }
  window.addEventListener('message',receive)
  async function render(){
    const parts=JSON.parse(await (await read('')).text())
    const loads=new Map()
    const load=path=>{
      if(!loads.has(path))loads.set(path,read(path)
        .then(blob=>urls.set(path,URL.createObjectURL(blob)))
        .finally(()=>loads.delete(path)))
      return loads.get(path)
    }
    const paths=[...new Set(parts.filter(p=>p.asset && !p.css).map(p=>p.asset))]
    for(let i=0;i<paths.length;i+=${INTRODUCTION_ASSET_READ_CONCURRENCY}){
      await Promise.all(paths.slice(i,i+${INTRODUCTION_ASSET_READ_CONCURRENCY}).map(load))
    }
    const cssUrl=path=>'url('+urls.get(path)+')'
    const html=parts.map(p=>{
      if(typeof p==='string')return p
      if(p.as==='font'||p.as==='image')return ''
      if(p.as==='url')return cssUrl(p.asset)
      if(p.css&&!urls.has(p.asset)){
        const css=p.css.map(value=>typeof value==='string'?value:cssUrl(value.path))
        urls.set(p.asset,URL.createObjectURL(new Blob(css,{type:'text/css'})))
      }
      return p.as+'="'+urls.get(p.asset)+'"'
    }).join('')
    document.open()
    install()
    window.addEventListener('message',receive)
    window.addEventListener('message',async ({source,data,ports})=>{
      if(source!==window || data?.type!=='introduction-asset' || !ports[0])return
      const {path,image}=data
      const port=ports[0]
      try{
        if(typeof path!=='string'||path.length>512||!(image?/\.(?:png|jpe?g|webp|gif|svg|avif)$/i:/\.(?:json|txt)$/i).test(path))throw Error()
        if(image){
          if(!urls.has(path))await load(path)
          port.postMessage(urls.get(path))
        }else{
          port.postMessage(new TextDecoder('utf-8',{fatal:true}).decode(await (await read(path)).arrayBuffer()))
        }
      }catch{port.postMessage(undefined)}
      port.close()
    })
    const doctype=html.match(/^\s*<!doctype[^>]*>/i)?.[0] || ''
    document.write(doctype+'<script>'+ ${JSON.stringify(directoryApi)} +'</script>'+html.slice(doctype.length))
    document.close()
  }
  render().catch(()=>send('directory-failed'))
`

// Installed in an isolated world. No bridge object, resource handle, token or
// application API is exposed to the authored page. Do not start a navigation
// for a package selection: the document must remain interactive on return.
export function observeApplication(prefix: string, introduction: boolean): string {
  return String.raw`(() => {
   if(window!==top)return
   const send=value=>console.info(${JSON.stringify(prefix)}+value)
   function install(){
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
   // Announce presence only. The workspace must receive the native drop itself.
   for (const phase of ['dragenter','dragover']) document.addEventListener(phase,event=>{
     if(!event.isTrusted || !event.dataTransfer?.types.includes('Files'))return
     event.preventDefault()
     if(phase==='dragenter')send('file-drag')
   },true)
   const imageById = new Map(), urls = new Map(), requested = new Map(), chunks = new Map()
   let nextRequestId = crypto.getRandomValues(new Uint32Array(1))[0]
   function installImages(send) {
     const destinations = undefined, targets = undefined
     ${imageLifecycle}
     ${imageObserver}
     window.addEventListener('message', ({source,data})=>{
       if(source!==window || data?.type!=='image-chunk' || !requested.has(data.id) || requested.get(data.id)!==data.requestId)return
       const image=imageById.get(data.id)
       if(!image || urls.has(data.id))return
       if(!data.data){chunks.delete(data.id);requested.delete(data.id);return}
       const parts=chunks.get(data.id) || []
       parts.push(Uint8Array.from(atob(data.data),c=>c.charCodeAt(0)))
       if(!data.last){chunks.set(data.id,parts);return}
       chunks.delete(data.id)
       const url=URL.createObjectURL(new Blob(parts,{type:data.mime}))
       urls.set(data.id,url)
       image.src=url
     })
     window.addEventListener('pagehide',()=>{
       observer?.disconnect()
       for(const id of requested.keys())releaseImage(id)
     },{once:true})
     document.addEventListener('load',({target:image})=>{
       ${restoreImageLayout}
     },true)
     if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',observeImages,{once:true})
     else observeImages()
   }
   installImages(message=>{
     if(message.type==='package-image-release')chunks.delete(message.id)
     send(message.type+':'+message.id+':'+message.requestId)
   })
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
     const value=anchor?anchor.getAttribute('href')?.trim():imageLink(event.target)
     if(!value || !/^(?:\.\/)?(?:attachment\/)?(?:[^\/:?#]+|\.resources\/[^/]+\/[^/]+)$/.test(value)) return
     event.preventDefault()
     if(event.isTrusted)send('link:'+value)
   }
   document.addEventListener('click',activate,true)
   document.addEventListener('keydown',activate,true)
   }
   if (!${introduction}) return install()
   function start(){
     if(!document.querySelector('meta[name="open-science-introduction-directory"]'))return install()
     ${directoryDocument}
   }
   if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true})
   else start()

 })()`
}

export function applicationMessage(
  prefix: string,
  message: string
):
  | import('../shared/source-preview').FrameImageMessage
  | { type: 'directory-failed' }
  | { type: 'file-drag' }
  | { type: 'branch' }
  | { type: 'chapter'; path: string; background: boolean }
  | { type: 'attachment'; destination: string }
  | { type: 'film-ready'; duration?: number }
  | undefined {
  if (message.length > 8192 || !message.startsWith(prefix)) return
  const data = message.slice(prefix.length)
  const asset = /^asset:(asset-[0-9]{1,6}):([0-9]{1,12}):(.*)$/s.exec(data)
  if (asset && asset[3].length <= 512)
    return {
      type: 'package-asset-request',
      id: asset[1],
      requestId: Number(asset[2]),
      path: asset[3]
    }
  const image =
    /^(package-image-request|package-image-release):(image-[0-9]{1,6}):([0-9]{1,12})$/.exec(data)
  if (image)
    return {
      type:
        image[1] === 'package-image-request' ? 'package-image-request' : 'package-image-release',
      id: image[2],
      requestId: Number(image[3])
    }
  if (data === 'directory-failed') return { type: 'directory-failed' }
  if (data === 'file-drag') return { type: 'file-drag' }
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

import { introductionBootstrap, INTRODUCTION_PROTOCOL } from '../shared/introduction-bootstrap'

// Offline scene players use nested srcdoc workspaces and load embedded assets through blob URLs.
export const scenePlayerPolicy =
  "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'; frame-src about:"

export const scenePreviewHeader = 'x-open-science-scene-video'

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
  const placeholders = new WeakMap();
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
      destinations.delete(url);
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
  const images = () => Array.from(document.querySelectorAll('img[data-open-science-image-id]'));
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
      if (!targets.has(id) || imageById.has(id)) continue;
      imageById.set(id, image);
      if (observer) observer.observe(image);
      else requestImage(id);
    }
  };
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
    const restore = placeholders.get(image);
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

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
  const imageById = new Map();
  const destinations = new Map();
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
  port.onmessage = ({ data }) => {
    if (!initialized && Array.isArray(data.parts)) {
      initialized = true;
      document.open();
      const html = data.parts.map(part => {
        if (typeof part === 'string') return part;
        imageById.set(part.id, undefined);
        destinations.set(part.id, part.destination);
        return 'data-open-science-image-id="' + part.id + '"';
      }).join('');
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
        return destinations.get(image.dataset.openScienceImageId);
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
          imageById.set(id, image);
          if (observer) observer.observe(image);
          else requestImage(id);
        }
      };
      port.onmessage = ({ data }) => {
        if (!data?.requestId || requested.get(data.id) !== data.requestId) return;
        if (data.type === 'package-image-response' && data.blob instanceof Blob) {
          if (urls.has(data.id)) return;
          const url = URL.createObjectURL(data.blob);
          urls.set(data.id, url);
          imageById.get(data.id).src = url;
        } else if (data.type === 'package-image-error') {
          requested.delete(data.id);
        }
      };
      window.addEventListener('pagehide', () => {
        observer?.disconnect();
        // The outer preview can outlive this document, including pending reads.
        for (const [id, requestId] of requested) send({ type: 'package-image-release', id, requestId });
        requested.clear();
        for (const url of urls.values()) URL.revokeObjectURL(url);
        urls.clear();
        port.close();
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
      observeImages();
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

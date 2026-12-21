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
  let observeImages = () => {};
  const imageById = new Map();
  const destinations = new Map();
  const urls = new Map();
  const placeholderStyles = new Map();
  const requested = new Set();
  const send = port.postMessage.bind(port);
  const preserveImageGeometry = (id, image) => {
    if (!image || placeholderStyles.has(id)) return;
    placeholderStyles.set(id, image.getAttribute('style'));
    const rect = image.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      image.style.width = rect.width + 'px';
      image.style.height = rect.height + 'px';
      return;
    }
    if (!image.naturalWidth || !image.naturalHeight) return;
    if (!image.hasAttribute('width')) image.setAttribute('width', String(image.naturalWidth));
    if (!image.hasAttribute('height')) image.setAttribute('height', String(image.naturalHeight));
    image.style.aspectRatio = image.naturalWidth + ' / ' + image.naturalHeight;
  };
  const releaseImage = id => {
    const image = imageById.get(id);
    const url = urls.get(id);
    if (url) {
      // Keep the intrinsic dimensions after dropping src so scroll position does not jump.
      preserveImageGeometry(id, image);
      URL.revokeObjectURL(url);
      urls.delete(id);
      image?.removeAttribute('src');
    }
    if (requested.delete(id)) send({ type: 'package-image-release', id });
  };
  const requestImage = id => {
    if (!imageById.has(id) || requested.has(id)) return;
    requested.add(id);
    send({ type: 'package-image-request', id });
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
      observeImages = () => {
        for (const image of images()) {
          const id = image.dataset.openScienceImageId;
          imageById.set(id, image);
          if (observer) observer.observe(image);
          else requestImage(id);
        }
      };
      port.onmessage = ({ data }) => {
        if (data?.type === 'package-image-response' && typeof data.id === 'string') {
          const image = imageById.get(data.id);
          if (!image || !requested.has(data.id) || !(data.blob instanceof Blob)) return;
          const previousUrl = urls.get(data.id);
          if (previousUrl) URL.revokeObjectURL(previousUrl);
          if (placeholderStyles.has(data.id)) {
            const style = placeholderStyles.get(data.id);
            if (style === null) image.removeAttribute('style');
            else image.setAttribute('style', style);
            placeholderStyles.delete(data.id);
          }
          const url = URL.createObjectURL(data.blob);
          urls.set(data.id, url);
          image.src = url;
          return;
        }
        if (data?.type === 'package-image-error' && typeof data.id === 'string') {
          requested.delete(data.id);
        }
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

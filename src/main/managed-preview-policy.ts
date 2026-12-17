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

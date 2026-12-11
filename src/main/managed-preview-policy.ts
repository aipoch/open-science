// Offline scene players use nested srcdoc workspaces and load embedded assets through blob URLs.
export const scenePlayerPolicy =
  "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'; frame-src about:"

export const scenePreviewHeader = 'x-open-science-scene-video'

// This first document hands a private port to its editor before any authored HTML runs.
// document.open replaces the DOM inside the same sandbox and response CSP.
export const htmlDraftFrameDocument = Buffer.from(`<!doctype html><meta charset="utf-8"><script>
(() => {
  const channel = new MessageChannel();
  const port = channel.port1;
  let initialized = false;
  port.onmessage = ({ data }) => {
    if (!initialized && Array.isArray(data.parts)) {
      initialized = true;
      document.open();
      document.addEventListener('click', event => {
        const anchor = event.target.closest?.('a[href]');
        if (!anchor) return;
        const href = anchor.getAttribute('href');
        if (!href || href.startsWith('#')) return;
        event.preventDefault();
        if (event.isTrusted) port.postMessage(href);
      }, true);
      const urls = new Map();
      const html = data.parts.map(part => {
        if (typeof part === 'string') return part;
        if (!urls.has(part)) urls.set(part, URL.createObjectURL(part));
        return 'src="' + urls.get(part) + '"';
      }).join('');
      document.write(html);
      document.close();
    }
  };
  parent.postMessage({ htmlDraftFrame: location.hash.slice(1) }, '*', [channel.port2]);
})();
</script>`)

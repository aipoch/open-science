// Portable Introduction Runtime v1. No parser, host APIs or external dependencies.
export const INTRODUCTION_PROTOCOL = { version: 1, capability: 'offline-assets' } as const

export function supportsIntroduction(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  return (
    'version' in value &&
    value.version === INTRODUCTION_PROTOCOL.version &&
    'capability' in value &&
    value.capability === INTRODUCTION_PROTOCOL.capability
  )
}

// The channel is unique to this view. Never replay requests across generations.
export function introductionOpens(
  nonce: string
): (value: unknown) => { href?: string; fileId?: string } | undefined {
  let sequence = 0
  let start = 0
  let count = 0
  return (value) => {
    if (!value || typeof value !== 'object') return
    const data = value as Record<string, unknown>
    if (
      data.nonce !== nonce ||
      data.version !== INTRODUCTION_PROTOCOL.version ||
      data.type !== 'open' ||
      data.sequence !== sequence + 1 ||
      Object.keys(data).length !== 5
    )
      return
    sequence++
    const now = performance.now()
    if (now - start >= 1000) {
      count = 0
      start = now
    }
    if (++count > 12) return
    if (typeof data.href === 'string' && data.href.length <= 4096) return { href: data.href }
    if (typeof data.fileId === 'string' && /^att_[a-zA-Z0-9-]{1,512}$/.test(data.fileId))
      return { fileId: data.fileId }
    return
  }
}

// Self-contained: this function is also embedded into the opaque guest below.
export function introductionAssetPath(src: string, fromCSS?: string): string | undefined {
  if (typeof src !== 'string' || src.length > 2048 || /[?#\\:]/u.test(src)) return
  const base = fromCSS ? fromCSS.split('/').slice(0, -1) : []
  const relative = !fromCSS && src.startsWith('./') ? src.slice(2) : src
  try {
    for (const raw of relative.split('/')) {
      if (fromCSS && raw === '.') continue
      if (fromCSS && raw === '..') {
        if (!base.length) return
        base.pop()
        continue
      }
      const name = decodeURIComponent(raw)
      if (
        name !== name.normalize('NFC') ||
        name.startsWith('.') ||
        /[. ]$|[<>"|?*]|%[a-f0-9]{2}/i.test(name) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
      )
        return
      if (!name || name === '.' || name === '..' || /[\\/:]|\p{Cc}/u.test(name)) return
      if (!base.length && /^(attachment|\.resources)$/i.test(name)) return
      base.push(name)
    }
  } catch {
    return
  }
  return base.length >= 2 ? base.join('/') : undefined
}

// The only guest code trusted by the adapter. Build from platform sources and run
// before document.write so no authored script can capture the private MessagePort.
export const introductionBootstrap = `(port,parts,web,nonce,bindImages) => {
  port.onmessage = null;
  const send = port.postMessage.bind(port);
  const close = port.close.bind(port);
  const assetPath = (${introductionAssetPath.toString()});
  document.open();
  const urls = new Map();
  const destinations = new Map();
  const observeImages = bindImages?.(port, parts, destinations);
  const images = new Map();
  const texts = new Map();
  const urlFor = (key, blob) => {
    if (!urls.has(key)) urls.set(key, URL.createObjectURL(blob));
    return urls.get(key);
  };
  // CSS can reference a font or image before its part appears in the document.
  // Establish every private media URL before resolving stylesheet dependencies.
  parts.forEach(part => {
    if (typeof part !== 'string' && (part.as === 'image' || part.as === 'font'))
      urlFor(part.asset, part.blob);
  });
  const html = parts.map(part => {
    if (typeof part === 'string') return part;
    if (part.id && observeImages) return 'data-open-science-image-id="' + part.id + '"';
    if (!part.asset) {
      const url = urlFor(part, part.blob);
      destinations.set(url, web ? part.fileId : part.destination);
      return 'src="' + url + '"';
    }
    if (part.as === 'image' || part.as === 'font') {
      const url = urlFor(part.asset,part.blob);
      if (part.as === 'image') images.set(part.asset,url);
      return '';
    }
    if (part.as === 'url') return 'url(' + urlFor(part.asset,part.blob) + ')';
    if (part.css && !urls.has(part.asset)) {
      const css = part.css.map(item => typeof item === 'string' ? item : 'url(' + urls.get(item.path) + ')');
      urlFor(part.asset,new Blob(css,{type:'text/css'}));
    }
    return part.as + '="' + urlFor(part.asset,part.blob) + '"';
  }).join('');
  const pending = new Map();
  const remember = pending.set.bind(pending);
  const waiting = pending.get.bind(pending);
  const forget = pending.delete.bind(pending);
  let serial = 0;
  port.onmessage = ({data}) => {
    if (data?.nonce !== nonce || data.type !== 'asset') return;
    const done = waiting(data.serial);
    forget(data.serial);
    done?.(data.value);
  };
  const lookup = table => {
    const get = table.get.bind(table);
    const set = table.set.bind(table);
    const remove = table.delete.bind(table);
    const image = table === images;
    return async src => {
      const path = assetPath(src);
      if (!path) throw new Error('INTRODUCTION_ASSET_UNAVAILABLE');
      const cached = get(path);
      if (cached !== undefined) return cached;
      const request = new Promise(resolve => {
        remember(++serial,resolve);
        send({type:'asset',nonce,serial,path,image});
      }).then(value => {
        if (value === undefined) throw new Error('INTRODUCTION_ASSET_UNAVAILABLE');
        return image ? urlFor(path,value) : value;
      });
      set(path,request);
      try {
        return await request;
      } catch (error) {
        remove(path);
        throw error;
      }
    };
  };
  Object.defineProperty(window, 'introduction', {
    value: Object.freeze({ getAssetUrl: lookup(images), getAssetText: lookup(texts) }),
    configurable: false, writable: false
  });
  const revoke = URL.revokeObjectURL.bind(URL);
  const dispose = urls.forEach.bind(urls, value => revoke(value));
  addEventListener('pagehide', event => {
    if (!event.isTrusted) return;
    dispose();
    close();
  }, true);
  if (!web) {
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
  }
  const closest = Function.call.bind(Element.prototype.closest);
  const attribute = Function.call.bind(Element.prototype.getAttribute);
  const path = Function.call.bind(Event.prototype.composedPath);
  const cancel = Function.call.bind(Event.prototype.preventDefault);
  const imageSrc = Function.call.bind(
    Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'currentSrc').get);
  const imageWidth = Function.call.bind(
    Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth').get);
  const getTarget = destinations.get.bind(destinations);
  const Image = HTMLImageElement;
  const ElementType = Element;
  const imageTarget = target => {
    if (!(target instanceof Image) || !imageWidth(target) ||
        closest(target, 'a,button,[role="button"]')) return;
    return getTarget(imageSrc(target));
  };
  let sequence = 0;
  const request = fields => send({type:'open',version:${INTRODUCTION_PROTOCOL.version},nonce,sequence:++sequence,...fields});
  const openImage = target => request(web ? {fileId:target} : {href:target});
  document.addEventListener('load', event => {
    const image = event.target;
    const target = imageTarget(image);
    if (!target) return;
    image.tabIndex = 0;
    image.style.cursor = 'pointer';
    image.setAttribute('role', 'link');
    if (!attribute(image,'aria-label') && !attribute(image,'aria-labelledby'))
      image.setAttribute('aria-label',attribute(image,'alt') || target);
  },true);
  addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'Enter') return;
    const element = path(event)[0];
    if (event.repeat) {
      if (element instanceof ElementType && closest(element, 'a,area[href]')) cancel(event);
      return;
    }
    const target = imageTarget(element);
    if (target) {
      cancel(event);
      openImage(target);
    }
  },true);
  const click = event => {
    const target = path(event)[0];
    if (!(target instanceof ElementType)) return;
    const anchor = closest(target, 'a,area[href]');
    if (anchor) {
      const href = attribute(anchor,'href') ?? attribute(anchor,'xlink:href');
      if (href === null) return;
      cancel(event);
      if (href.trimStart()[0] === '#') {
        location.hash = href.trim();
        return;
      }
      if (event.isTrusted && href.length <= 4096 && !assetPath(href))
        request({href});
      return;
    }
    const destination = imageTarget(target);
    if (event.isTrusted && destination) {
      cancel(event);
      openImage(destination);
    }
  };
  addEventListener('click', click, true);
  addEventListener('auxclick', click, true);
  for (const api of ['RTCPeerConnection','webkitRTCPeerConnection','mozRTCPeerConnection']) {
    const descriptor = Object.getOwnPropertyDescriptor(window,api);
    if (!descriptor || descriptor.configurable || descriptor.writable)
      Object.defineProperty(window,api,{value:undefined,configurable:false,writable:false});
  }
  document.write(html);
  document.close();
  observeImages?.();
  send({ introductionReady: ${INTRODUCTION_PROTOCOL.version}, nonce });
}`

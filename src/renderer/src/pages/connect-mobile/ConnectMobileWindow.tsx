import { QRCodeSVG } from '@rc-component/qrcode'
import { Copy, RefreshCw, Wifi, Globe2, Power, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { RemoteAccessMode, RemoteAccessSnapshot } from '../../../../shared/remote-access'
import { Button } from '@/components/ui/button'
import { lifecycleLabel, useModeNavigation } from './remote-access-mode'

type MobileController = {
  snapshot?: RemoteAccessSnapshot
  busy: boolean
  error?: string
  run: (action: () => Promise<RemoteAccessSnapshot>) => Promise<unknown>
}

type ConnectMobilePanelProps = {
  embedded?: boolean
  controller?: MobileController
}

export const ConnectMobilePanel = ({
  embedded = false,
  controller
}: ConnectMobilePanelProps): React.JSX.Element =>
  controller ? (
    <MobileContent embedded={embedded} {...controller} />
  ) : (
    <IndependentMobilePanel embedded={embedded} />
  )

const IndependentMobilePanel = ({ embedded }: { embedded: boolean }): React.JSX.Element => {
  const generation = useRef(0)
  const [snapshot, setSnapshot] = useState<RemoteAccessSnapshot>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    const load = (): void => {
      const request = ++generation.current
      void window.api.remoteAccess
        .getSnapshot()
        .then((value) => {
          if (!active || request !== generation.current) return
          setSnapshot(value)
          setError(undefined)
        })
        .catch((cause: unknown) => {
          if (active && request === generation.current) setError(String(cause))
        })
    }
    load()
    const unsubscribe = window.api.remoteAccess.onChanged(load)
    const poll = setInterval(load, 5000)
    return () => {
      active = false
      unsubscribe()
      clearInterval(poll)
    }
  }, [])

  const run = async (action: () => Promise<RemoteAccessSnapshot>): Promise<void> => {
    generation.current++
    setBusy(true)
    setError(undefined)
    try {
      const next = await action()
      // Discard progress reads started before or during the completed action.
      generation.current++
      setSnapshot(next)
      setError(undefined)
    } catch (cause) {
      setError(String(cause))
      const request = ++generation.current
      const latest = await window.api.remoteAccess.getSnapshot().catch(() => undefined)
      if (latest && request === generation.current) setSnapshot(latest)
    } finally {
      setBusy(false)
    }
  }

  return (
    <MobileContent
      embedded={embedded}
      snapshot={snapshot}
      busy={busy}
      error={error ?? snapshot?.error}
      run={run}
    />
  )
}

const MobileContent = ({
  embedded,
  snapshot,
  busy,
  error,
  run
}: MobileController & { embedded: boolean }): React.JSX.Element => {
  const { t } = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  const modes = ['off', 'lan', 'pinggy'] as const
  const radioProps = useModeNavigation(snapshot?.mode, modes)
  const trigger = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (busy || !trigger.current) return
    if (document.activeElement === document.body) trigger.current.focus()
    trigger.current = null
  }, [busy, snapshot])

  const chooseMode = (mode: RemoteAccessMode): void => {
    void run(() => window.api.remoteAccess.setMode({ mode }))
  }

  const offer =
    (snapshot?.mode === 'lan' || snapshot?.mode === 'pinggy') &&
    snapshot.canManage &&
    snapshot.enabled &&
    snapshot.lifecycle === 'running' &&
    snapshot.offer &&
    snapshot.offer.expiresAt > now
      ? snapshot.offer
      : undefined
  const devices = snapshot?.connectedDevices ?? snapshot?.trustedBrowsers ?? []
  const remaining = offer ? Math.ceil((offer.expiresAt - now) / 1000) : 0
  const isTunnel = snapshot?.mode === 'pinggy'
  const isLan = snapshot?.mode === 'lan'
  const placeholder = !snapshot
    ? error
      ? t('Connection unavailable')
      : t('Loading remote access…')
    : (!isTunnel && !isLan) || snapshot.lifecycle === 'stopping'
      ? lifecycleLabel(snapshot, t)
      : snapshot.lifecycle === 'error' || snapshot.lifecycle === 'disabled'
        ? t('Connection unavailable')
        : isTunnel
          ? t('Establishing secure tunnel…')
          : t('Preparing connection…')

  const modeSwitch = (
    <div
      className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1"
      role="radiogroup"
      aria-label={t('Connection mode')}
      aria-description={t('Use arrow keys to move and Space or Enter to apply a mode.')}
    >
      {modes.map((mode) => {
        const Icon = mode === 'off' ? Power : mode === 'lan' ? Wifi : Globe2
        const selected = snapshot?.mode === mode
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            {...radioProps(mode)}
            aria-checked={selected}
            disabled={busy || !snapshot?.canManage}
            className={`flex h-8 items-center justify-center gap-2 rounded-md text-sm transition-colors focus-visible:keyboard-focus disabled:pointer-events-none disabled:opacity-50 ${
              selected
                ? 'bg-background font-medium text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground'
            }`}
            onClick={(event) => {
              if (selected) return
              trigger.current = event.currentTarget
              chooseMode(mode)
            }}
          >
            <Icon className="size-4" aria-hidden="true" />
            {mode === 'off' ? t('Off') : mode === 'lan' ? t('WiFi') : t('Internet')}
          </button>
        )
      })}
    </div>
  )

  const modeHint = (
    <p className="text-xs leading-relaxed text-muted-foreground">
      {!isLan && !isTunnel
        ? t('Choose WiFi or Internet to connect a mobile device.')
        : isTunnel
          ? t(
              'Connect over the internet through Pinggy. Traffic passes through a third-party server.'
            )
          : t('Connect your mobile device to the same WiFi as this computer.')}
    </p>
  )

  const addressSelect =
    snapshot?.mode === 'lan' && (snapshot.lan?.addresses.length ?? 0) > 1 ? (
      <select
        className="h-8 w-full rounded-md border bg-background px-2 text-sm"
        value={snapshot.lan?.selectedAddress ?? ''}
        aria-label={t('Local network address')}
        disabled={busy || !snapshot.canManage}
        onChange={(event) =>
          void run(() => window.api.remoteAccess.selectLanAddress({ address: event.target.value }))
        }
      >
        {snapshot.lan?.addresses.map((address) => (
          <option key={address} value={address}>
            {address}
          </option>
        ))}
      </select>
    ) : null

  const qrCode = (size: number): React.JSX.Element =>
    offer ? (
      // Keep a white quiet zone so the code stays scannable in dark mode.
      <div className="rounded-lg bg-white p-2.5">
        <QRCodeSVG value={offer.url} size={size} />
      </div>
    ) : (
      <div
        className="flex items-center justify-center rounded-lg border border-dashed px-3 text-center text-xs text-muted-foreground"
        role="status"
        style={{ width: size + 20, height: size + 20 }}
      >
        {placeholder}
      </div>
    )

  const linkRow = offer ? <OfferLink key={offer.url} url={offer.url} /> : null

  const password =
    isTunnel && offer?.password ? (
      <p className="text-sm">
        {t('Connection password')}:{' '}
        <strong className="font-mono text-lg tracking-widest">{offer.password}</strong>
      </p>
    ) : null

  const notes = (
    <>
      {snapshot?.mode === 'lan' ? (
        <p className="text-xs text-muted-foreground">
          {t('Allow incoming connections if prompted by your system. Avoid public WiFi.')}
        </p>
      ) : null}
      {isTunnel && snapshot.pinggy?.tier === 'free' ? (
        <p className="text-xs text-muted-foreground">
          {t('Free tunnels change address every 60 minutes. Scan again after reconnection.')}
        </p>
      ) : null}
      {error ? (
        <Alert variant="inline" level="warning" role="alert" description={t(error)} />
      ) : null}
    </>
  )

  const refreshButton = (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className="size-8"
      disabled={!offer || busy || !snapshot?.canManage}
      title={t('Refresh QR code')}
      aria-label={t('Refresh QR code')}
      onClick={() => void run(() => window.api.remoteAccess.refreshOffer())}
    >
      <RefreshCw className="size-4" />
    </Button>
  )

  const devicesBar = (
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-muted-foreground">
        {t('Connected devices')} ({devices.length})
      </span>
      <div className="flex items-center gap-1">
        {devices.length ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-8"
            disabled={busy || !snapshot?.canManagePairing}
            title={t('Revoke all')}
            aria-label={t('Revoke all')}
            onClick={() =>
              void run(() =>
                window.api.remoteAccess.revokeBrowsers({
                  browserIds: devices.map(({ id }) => id)
                })
              )
            }
          >
            <Trash2 className="size-4" />
          </Button>
        ) : null}
        {embedded ? null : refreshButton}
      </div>
    </div>
  )

  if (embedded) {
    return (
      <div className="overflow-hidden rounded-xl border text-foreground">
        <div className="flex flex-col gap-5 p-4 sm:flex-row sm:items-start">
          <div className="flex shrink-0 justify-center">{qrCode(152)}</div>
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            {modeSwitch}
            {modeHint}
            {addressSelect}
            {linkRow}
            {password}
            {offer ? (
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <span>{t('Refreshes in {{seconds}} s', { seconds: remaining })}</span>
                {refreshButton}
              </div>
            ) : null}
            {notes}
          </div>
        </div>
        <div className="border-t bg-muted/30 px-4 py-2">{devicesBar}</div>
      </div>
    )
  }

  return (
    <main className="flex h-screen flex-col gap-3 overflow-auto bg-background px-6 py-5 text-foreground">
      <header className="text-center">
        <div className="text-sm font-semibold">Open-Science</div>
        <h1 className="mt-2 text-lg font-semibold">{t('Connect mobile device')}</h1>
      </header>
      {modeSwitch}
      <div className="min-h-10 text-center">{modeHint}</div>
      {addressSelect}
      <div className="flex shrink-0 justify-center">{qrCode(200)}</div>
      {linkRow}
      <div className="space-y-2 text-center">
        {password}
        {offer ? (
          <p className="text-xs text-muted-foreground">
            {t('Refreshes in {{seconds}} s', { seconds: remaining })}
          </p>
        ) : null}
        {notes}
      </div>
      <footer className="mt-auto border-t pt-3">{devicesBar}</footer>
    </main>
  )
}

const OfferLink = ({ url }: { url: string }): React.JSX.Element => {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          readOnly
          aria-label={t('Link')}
          value={url}
          onFocus={(event) => event.currentTarget.select()}
          className="flex-1 font-mono text-xs md:text-xs"
        />
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="size-8"
                aria-label={t('Copy link')}
                onClick={() => void copy()}
              >
                <Copy className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('Copy link')}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
      {failed ? (
        <Alert
          variant="inline"
          level="warning"
          role="alert"
          description={t('Could not copy the browser link. Select it and copy it manually.')}
        />
      ) : null}
    </>
  )
}

export const ConnectMobileWindow = (): React.JSX.Element => <ConnectMobilePanel />

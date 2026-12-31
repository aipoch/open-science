import 'reflect-metadata'
import { webcrypto } from 'node:crypto'
import { X509CertificateGenerator } from '@peculiar/x509'
import type { Locator, Page } from '@playwright/test'

export const sourceScroll = (code: Locator, distance = 0): Promise<number> =>
  code.evaluate((node, amount) => {
    for (let p: HTMLElement | null = node as HTMLElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) {
        if (amount) p.scrollTop = amount
        return p.scrollTop
      }
    }
    throw Error('Missing source scroller')
  }, distance)

export const browserSurface = (page: Page): Locator =>
  page.locator('webview:visible,[data-hosted-browser][data-ready=true]:visible')

export const guestPage = (page: Page): Page | undefined =>
  page
    .context()
    .pages()
    .find((p) => p.url().startsWith('open-science-preview://app-'))

// Exercise the real host hit target in both engines, including scroll and focus.
export const clickBrowserRow =
  (surface: Locator, x: number) =>
  (y: number): Promise<void> =>
    surface.click({ position: { x, y } })

export async function previewTlsCertificate(): Promise<{ key: string; cert: string }> {
  const keys = await webcrypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  )
  const certificate = await X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: '01',
      name: 'CN=127.0.0.1',
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 86_400_000),
      signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      keys
    },
    webcrypto as unknown as Crypto
  )
  const pem = certificate.toString('pem')
  const key = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))
  const privateKey = `-----BEGIN PRIVATE KEY-----\n${key
    .toString('base64')
    .match(/.{1,64}/g)!
    .join('\n')}\n-----END PRIVATE KEY-----\n`
  return { cert: pem, key: privateKey }
}

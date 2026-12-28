import { expect, test } from '@playwright/test'

// Observe Web Audio activity rather than treating the hook's labels as proof of playback.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const audio = { scheduled: 0, ended: 0, closed: 0 }
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args)
      audio.scheduled++
      this.addEventListener(
        'ended',
        () => {
          audio.ended++
        },
        { once: true }
      )
    }
    const close = AudioContext.prototype.close
    AudioContext.prototype.close = async function () {
      await close.call(this)
      audio.closed++
    }
    Object.assign(window, { providerSpeechAudio: audio })
  })
  await page.goto('/provider-speech-production.html')
})

const audio = (): { scheduled: number; ended: number; closed: number } =>
  (
    window as unknown as {
      providerSpeechAudio: { scheduled: number; ended: number; closed: number }
    }
  ).providerSpeechAudio

test('plays audio before the next PCM block arrives, then finishes and closes its context', async ({
  page
}) => {
  await page.getByRole('button', { name: 'Read aloud' }).click()
  await expect
    .poll(() => page.evaluate(audio), {
      message: 'first audio already played with the provider gated'
    })
    .toMatchObject({ scheduled: 1, ended: 1, closed: 0 })
  await page.getByRole('button', { name: 'Release second PCM chunk' }).click()
  await expect(page.getByTestId('reads')).toHaveText('3')
  await expect(page.getByTestId('status')).toHaveText('idle')
  await expect.poll(() => page.evaluate(audio)).toEqual({ scheduled: 2, ended: 2, closed: 1 })
})

test('stops playback without scheduling late PCM', async ({ page }) => {
  await page.getByRole('button', { name: 'Read aloud' }).click()
  await expect.poll(() => page.evaluate(audio)).toMatchObject({ scheduled: 1 })
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByTestId('cancellations')).toHaveText('1')
  await page.getByRole('button', { name: 'Release second PCM chunk' }).click()
  await expect(page.getByTestId('status')).toHaveText('idle')
  await expect.poll(() => page.evaluate(audio)).toMatchObject({ scheduled: 1, closed: 1 })
})

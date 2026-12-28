import {
  defineApplicationCommand,
  defineApplicationCommandGroup,
  type ApplicationCommandRegistrar
} from '../application-command-router'
import { z } from 'zod'
import {
  defineApplicationCommandContract,
  validationCodec
} from '../../shared/application-command-contract'
import {
  speechPcmChunkRequestSchema,
  speechPcmChunkResultSchema,
  speechSegmentRequestSchema,
  speechSegmentResultSchema,
  type SpeechPcmChunkRequest,
  type SpeechPcmChunkResult,
  type SpeechSegmentRequest,
  type SpeechSegmentResult
} from '../../shared/speech-answer'
import type { AnswerSpeechOwner } from './answer-speech-owner'
import type { ApplicationCommandInstallation } from '../application-command-router'

const speechApplicationCommands = Object.freeze({
  readAnswerPcmChunk: defineApplicationCommand<
    'speech:read-answer-pcm-chunk',
    readonly [request: SpeechPcmChunkRequest],
    SpeechPcmChunkResult
  >(
    'speech:read-answer-pcm-chunk',
    defineApplicationCommandContract(
      validationCodec(z.tuple([speechPcmChunkRequestSchema])),
      validationCodec(speechPcmChunkResultSchema)
    )
  ),
  readAnswerSegment: defineApplicationCommand<
    'speech:read-answer-segment',
    readonly [request: SpeechSegmentRequest],
    SpeechSegmentResult
  >(
    'speech:read-answer-segment',
    defineApplicationCommandContract(
      validationCodec(z.tuple([speechSegmentRequestSchema])),
      validationCodec(speechSegmentResultSchema)
    )
  ),
  cancelReadAnswer: defineApplicationCommand<
    'speech:cancel-read-answer',
    readonly [requestId: string],
    void
  >(
    'speech:cancel-read-answer',
    defineApplicationCommandContract(
      validationCodec(z.tuple([z.string().uuid()])),
      validationCodec(z.void())
    )
  )
})

const speechApplicationCommandGroup = defineApplicationCommandGroup('speech', [
  speechApplicationCommands.readAnswerPcmChunk,
  speechApplicationCommands.readAnswerSegment,
  speechApplicationCommands.cancelReadAnswer
])

const registerSpeechApplicationCommands = (
  registrar: ApplicationCommandRegistrar,
  owner: AnswerSpeechOwner
): ApplicationCommandInstallation & {
  whenIdle(): Promise<void>
} => {
  const scope = registrar.createScope()
  const pending = new Set<Promise<unknown>>()
  const track = <Result>(task: Promise<Result>): Promise<Result> => {
    pending.add(task)
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task)
    )
    return task
  }
  try {
    scope.registerGroup(speechApplicationCommandGroup, {
      'speech:read-answer-pcm-chunk': ({ callerLease, args }) =>
        track(owner.readPcmChunk(callerLease.owner ?? callerLease, args[0], callerLease.signal)),
      'speech:read-answer-segment': ({ callerLease, args }) =>
        track(owner.readSegment(callerLease.owner ?? callerLease, args[0], callerLease.signal)),
      'speech:cancel-read-answer': ({ callerLease, args }) => {
        owner.cancel(callerLease.owner ?? callerLease, args[0])
      }
    })
    const installation = scope.complete(() => {
      void track(owner.close())
    })
    return {
      ...installation,
      async whenIdle(): Promise<void> {
        while (pending.size) await Promise.allSettled([...pending])
      }
    }
  } catch (error) {
    scope.rollback()
    throw error
  }
}

export {
  registerSpeechApplicationCommands,
  speechApplicationCommandGroup,
  speechApplicationCommands
}

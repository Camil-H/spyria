import type { Transact, ZeroContext } from '@spyria/db/zero-queries'
import { chatId, historySinceOf } from '@spyria/kernel'
import { z } from 'zod/mini'
import { maximumAttachmentBytes, mediaKindOf } from '../domain/attachments.ts'
import { AttachmentTooLarge } from '../domain/errors.ts'
import { createPostgresHistorySettingsTransactor } from '../integrations/postgres-history.ts'
import { createTransactingZeroTransactor } from '../integrations/zero-transactor.ts'
import { chooseHistoryPeriod, readHistoryPeriod } from '../operations/history-period.ts'
import { uploadAttachment } from '../operations/upload-attachment.ts'

const questionAnswer = z.union([
  z.object({ approve: z.boolean() }),
  z.object({
    answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
    free: z.optional(z.record(z.string(), z.string())),
  }),
])
export type QuestionAnswer = z.infer<typeof questionAnswer>

export const questionAnswerOf = (body: unknown) => questionAnswer.safeParse(body).data

const cappedBodyOf = async (request: Request, maximumBytes: number) => {
  if (Number(request.headers.get('content-length') ?? 0) > maximumBytes) throw new AttachmentTooLarge()
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    size += chunk.length
    if (size > maximumBytes) throw new AttachmentTooLarge()
    chunks.push(chunk)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

export const uploadAttachmentFromRequest = (
  transact: Transact,
  context: ZeroContext,
  { chatId: rawChatId, name, request }: { chatId: string; name: string; request: Request },
) =>
  uploadAttachment(
    { transactor: createTransactingZeroTransactor(transact, context.workspaceId) },
    {
      id: crypto.randomUUID(),
      chatId: chatId(rawChatId),
      uploaderId: context.userId,
      name,
      readContent: () => cappedBodyOf(request, maximumAttachmentBytes),
    },
  )

export const mediaResponseOf = ({
  content,
  mediaType,
  name,
  isImmutable,
}: {
  content: Uint8Array<ArrayBuffer>
  mediaType: string
  name: string
  isImmutable: boolean
}) =>
  new Response(content, {
    headers: {
      'content-type': mediaType,
      'content-length': String(content.length),
      'content-disposition': `${mediaKindOf(mediaType) === 'file' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': isImmutable ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    },
  })

const historyDependenciesOf = (transact: Transact, context: ZeroContext) => ({
  transactor: createPostgresHistorySettingsTransactor(transact, context.workspaceId),
})

export const historyPeriodFromRequest = (transact: Transact, context: ZeroContext, body?: unknown) =>
  body === undefined
    ? readHistoryPeriod(historyDependenciesOf(transact, context))
    : chooseHistoryPeriod(historyDependenciesOf(transact, context), {
        memberId: context.userId,
        periodDays: (body as { periodDays?: unknown } | null)?.periodDays,
      })

export const historySinceFor = async (transact: Transact, context: ZeroContext) =>
  historySinceOf((await readHistoryPeriod(historyDependenciesOf(transact, context))).periodDays, Date.now()) ??
  undefined

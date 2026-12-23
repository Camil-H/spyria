import { buttonClass, fieldClass, ghostButtonClass, Spinner } from '@spyria/ui'
import { type FormEvent, use, useState } from 'react'
import { isOpenQuestion } from '../domain/agent-status.ts'
import type { AgentQuestion, AgentStep } from '../domain/agent-steps.ts'
import type { ConversationMessage } from '../queries/get-conversation.ts'
import type { QuestionAnswer } from './endpoints.ts'
import { QuestionAnswererContext } from './providers.tsx'

type QuestionStep = Extract<AgentStep, { type: 'question' }>

const alwaysAllowAnswer = { approve: true, always: true }
const allowOnceAnswer = { approve: true }
const denyAnswer = { approve: false }

const closedLabels = { stopped: 'Stopped', cancelled: 'Cancelled', turn_end: 'Closed at turn end', expired: 'Expired' }
const refusalNotices: Record<number, string> = {
  403: 'You cannot answer in this chat',
  409: 'This question is no longer waiting for an answer',
}

const outcomeOf = (step: QuestionStep, answeredByName: string | undefined) => {
  if (step.closed) return closedLabels[step.closed]
  const by = answeredByName ? ` by ${answeredByName}` : ''
  if (step.kind === 'approval') return `${step.approved ? 'Approved' : 'Denied'}${by}`
  const isSkipped =
    Object.keys(step.answers ?? {}).length === 0 && Object.values(step.free ?? {}).every((text) => text === '')
  return `${isSkipped ? 'Skipped' : 'Answered'}${by}`
}

const answerTextOf = (question: AgentQuestion, step: QuestionStep) =>
  [
    ...[step.answers?.[question.id] ?? []]
      .flat()
      .map((value) => question.options.find((option) => option.value === value)?.label ?? value),
    step.free?.[question.id],
  ]
    .filter(Boolean)
    .join(', ')

const QuestionCard = ({ message }: { message: ConversationMessage }) => {
  const step = message.step as QuestionStep
  const [chosen, setChosen] = useState<Record<string, string[]>>({})
  const [free, setFree] = useState<Record<string, string>>({})
  const [notice, setNotice] = useState<string>()
  const [sentAnswer, setSentAnswer] = useState<QuestionAnswer>()
  const isPending = isOpenQuestion(step)
  const answerer = use(QuestionAnswererContext)
  const canAnswer =
    isPending &&
    (step.kind === 'approval' ? step.approval?.answererId === answerer.viewerId : answerer.mayAnswerAsPrompter)
  const isSending = sentAnswer !== undefined
  const send = async (answer: QuestionAnswer) => {
    setSentAnswer(answer)
    const status = await answerer.answer(step.questionId, answer).catch(() => 0)
    if (status !== 200) setSentAnswer(undefined)
    setNotice(status === 200 ? undefined : (refusalNotices[status] ?? 'The answer could not be sent'))
  }
  const labelOf = (answer: { approve: boolean; always?: boolean }, label: string, pendingLabel: string) =>
    sentAnswer &&
    'approve' in sentAnswer &&
    sentAnswer.approve === answer.approve &&
    sentAnswer.always === answer.always ? (
      <span className="flex items-center gap-1.5">
        <Spinner />
        {pendingLabel}
      </span>
    ) : (
      label
    )
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void send({
      answers: Object.fromEntries(
        (step.questions ?? []).flatMap((question) => {
          const values = chosen[question.id] ?? []
          return values.length === 0 ? [] : [[question.id, question.multi ? values : (values[0] ?? '')]]
        }),
      ),
      free: Object.fromEntries(Object.entries(free).filter(([, text]) => text.trim() !== '')),
    })
  }
  const choose = (question: AgentQuestion, value: string, isChecked: boolean) => {
    const values = chosen[question.id] ?? []
    if (!question.multi) setFree({ ...free, [question.id]: '' })
    setChosen({
      ...chosen,
      [question.id]: question.multi
        ? isChecked
          ? [...values, value]
          : values.filter((chosenValue) => chosenValue !== value)
        : [value],
    })
  }
  const writeFree = (question: AgentQuestion, text: string) => {
    setFree({ ...free, [question.id]: text })
    if (!question.multi && text !== '') setChosen({ ...chosen, [question.id]: [] })
  }
  const outcome = !isPending && <p className="text-xs text-muted">{outcomeOf(step, message.answeredByName)}</p>
  const alert = notice && (
    <p role="alert" className="rounded-md bg-removed px-2 py-1 text-sm">
      {notice}
    </p>
  )
  if (step.approval)
    return (
      <section
        aria-label="Tool approval"
        className="flex flex-col gap-2 rounded-lg border border-line bg-raised p-3 text-sm"
      >
        <p>
          The agent asks to run <strong>{step.approval.tool}</strong> ({step.approval.server}) on{' '}
          {step.approval.prompterName}'s prompt
        </p>
        <pre className="overflow-x-auto rounded-md bg-app px-2 py-1 font-mono text-xs">{step.approval.arguments}</pre>
        {canAnswer && (
          <div className="flex flex-wrap gap-2">
            {step.approval.mayAlwaysAllow && (
              <button
                type="button"
                className={buttonClass}
                disabled={isSending}
                onClick={() => send(alwaysAllowAnswer)}
              >
                {labelOf(alwaysAllowAnswer, 'Always allow', 'Allowing…')}
              </button>
            )}
            <button
              type="button"
              className={step.approval.mayAlwaysAllow ? ghostButtonClass : buttonClass}
              disabled={isSending}
              onClick={() => send(allowOnceAnswer)}
            >
              {labelOf(allowOnceAnswer, 'Allow this time', 'Allowing…')}
            </button>
            <button type="button" className={ghostButtonClass} disabled={isSending} onClick={() => send(denyAnswer)}>
              {labelOf(denyAnswer, 'Deny', 'Denying…')}
            </button>
          </div>
        )}
        {isPending && !canAnswer && (
          <p className="text-xs text-muted">Waiting for {step.approval.answererName}'s approval</p>
        )}
        {outcome}
        {alert}
      </section>
    )
  return (
    <form
      aria-label="Question"
      onSubmit={submit}
      className="flex flex-col gap-3 rounded-lg border border-line bg-raised p-3 text-sm"
    >
      {(step.questions ?? []).map((question) => (
        <fieldset key={question.id} disabled={!canAnswer} className="flex flex-col gap-1.5">
          <legend className="mb-1">
            {question.header && <span className="block text-xs text-muted">{question.header}</span>} {question.text}
          </legend>
          {isPending ? (
            <>
              {question.options.map((option) => (
                <label key={option.value} className="flex items-baseline gap-2 pointer-coarse:py-2">
                  <input
                    type={question.multi ? 'checkbox' : 'radio'}
                    name={`${step.questionId}-${question.id}`}
                    value={option.value}
                    checked={chosen[question.id]?.includes(option.value) ?? false}
                    onChange={(event) => choose(question, option.value, event.target.checked)}
                    className="accent-accent"
                  />
                  <span>
                    {option.label}{' '}
                    {option.description && <span className="text-xs text-muted">{option.description}</span>}
                  </span>
                </label>
              ))}
              {question.free && (
                <input
                  aria-label={`Other answer to ${question.text}`}
                  placeholder="Other"
                  value={free[question.id] ?? ''}
                  onChange={(event) => writeFree(question, event.target.value)}
                  className={fieldClass}
                />
              )}
            </>
          ) : (
            answerTextOf(question, step) && <p className="text-ink">{answerTextOf(question, step)}</p>
          )}
        </fieldset>
      ))}
      {canAnswer && (
        <div className="flex gap-2">
          <button type="submit" className={buttonClass} disabled={isSending}>
            Submit
          </button>
          <button type="button" className={ghostButtonClass} disabled={isSending} onClick={() => send({ answers: {} })}>
            Skip
          </button>
        </div>
      )}
      {outcome}
      {alert}
    </form>
  )
}

export default QuestionCard

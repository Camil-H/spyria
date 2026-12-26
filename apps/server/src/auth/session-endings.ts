import type { Database } from '@spyria/db/postgres'
import { log } from '@spyria/kernel'

const sessionsEndedChannel = 'sessions_ended'

type WatchedSession = { workspaceId: string; sessionId: string; end: () => void }

const listenRetryMilliseconds = 5000
const shortestAccessEndCheckMilliseconds = 1000
const longestTimerMilliseconds = 2 ** 31 - 1

const keyOf = ({ workspaceId, sessionId }: { workspaceId: string; sessionId: string }) => `${workspaceId}/${sessionId}`

const watchSessionEndingsIn = (database: Database) => {
  const watched = new Set<WatchedSession>()
  let isCheckDue = false
  let isChecking = false
  let hasLoggedListenFailure = false
  let listening: Promise<{ unlisten: () => Promise<void> } | undefined> | undefined
  let accessEndCheck: ReturnType<typeof setTimeout> | undefined
  const checkAtAccessEnd = (accessEndsAt: number[]) => {
    clearTimeout(accessEndCheck)
    accessEndCheck = undefined
    if (accessEndsAt.length === 0 || watched.size === 0) return
    const delay = Math.min(
      Math.max(Math.min(...accessEndsAt) - Date.now(), shortestAccessEndCheckMilliseconds),
      longestTimerMilliseconds,
    )
    accessEndCheck = setTimeout(check, delay)
    accessEndCheck.unref()
  }
  const endEndedSessions = async () => {
    const sessions = [...watched]
    if (sessions.length === 0) return checkAtAccessEnd([])
    const liveSessions = await database.$client<
      { workspaceId: string; sessionId: string; accessEndsAt: number | null }[]
    >`
      select sessions.workspace_id as "workspaceId", sessions.id as "sessionId",
        (extract(epoch from memberships.access_expires_at) * 1000)::float8 as "accessEndsAt"
      from sessions left join memberships using (workspace_id, user_id)
      where (sessions.workspace_id, sessions.id) in (
          select * from unnest(${sessions.map(({ workspaceId }) => workspaceId)}::text[],
            ${sessions.map(({ sessionId }) => sessionId)}::text[]))
        and (memberships.access_expires_at is null or memberships.access_expires_at > now())`
    const liveKeys = new Set(liveSessions.map(keyOf))
    for (const session of sessions) if (!liveKeys.has(keyOf(session)) && watched.delete(session)) session.end()
    checkAtAccessEnd(liveSessions.flatMap(({ accessEndsAt }) => (accessEndsAt === null ? [] : [accessEndsAt])))
  }
  const check = () => {
    isCheckDue = true
    if (isChecking) return
    isChecking = true
    void (async () => {
      while (isCheckDue) {
        isCheckDue = false
        await endEndedSessions().catch((error: unknown) =>
          log.warn({ event: 'session.ending_check_failed', body: 'Ended sessions could not be checked', error }),
        )
      }
      isChecking = false
    })()
  }
  const listen = () => {
    listening ??= database.$client.listen(sessionsEndedChannel, check, check).then(
      (listener) => {
        hasLoggedListenFailure = false
        check()
        return listener
      },
      (error: unknown) => {
        if (!hasLoggedListenFailure)
          log.warn({
            event: 'session.listen_failed',
            body: 'Streams of ended sessions close only when their token expires',
            error,
          })
        hasLoggedListenFailure = true
        listening = undefined
        setTimeout(() => watched.size > 0 && listen(), listenRetryMilliseconds).unref()
        return undefined
      },
    )
  }
  return {
    watch: (session: WatchedSession) => {
      watched.add(session)
      listen()
      check()
      return () => {
        watched.delete(session)
      }
    },
    isWatching: (session: { workspaceId: string; sessionId: string }) =>
      [...watched].some((watchedSession) => keyOf(watchedSession) === keyOf(session)),
    release: async () => {
      watched.clear()
      checkAtAccessEnd([])
      await (await listening)?.unlisten()
    },
  }
}

const sessionEndingsByDatabase = new Map<Database, ReturnType<typeof watchSessionEndingsIn>>()

export const sessionEndingsOf = (database: Database) => {
  const sessionEndings = sessionEndingsByDatabase.get(database) ?? watchSessionEndingsIn(database)
  sessionEndingsByDatabase.set(database, sessionEndings)
  return sessionEndings
}

export const releaseSessionEndings = async (database: Database) => {
  const sessionEndings = sessionEndingsByDatabase.get(database)
  sessionEndingsByDatabase.delete(database)
  await sessionEndings?.release()
}

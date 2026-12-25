import { formatClockTime } from '@spyria/ui'
import type { ChangeGroup } from '../domain/workspace.ts'
import { FileDiffList } from './FileDiffList.tsx'
import { emptyClass } from './ui.ts'

export const ChangeGroupSections = ({
  groups,
  isExpanded,
  toggle,
}: {
  groups: readonly ChangeGroup[]
  isExpanded: (groupKey: string, path: string) => boolean
  toggle: (groupKey: string, path: string) => void
}) =>
  groups.map(({ sha, title, commit, changes, isCut }) => (
    <section key={sha ?? title} aria-label={sha ? `Commit ${sha}` : title || undefined} className="flex flex-col gap-2">
      {(sha || title) && (
        <h3 className="text-xs font-medium text-muted">
          {sha && <span className="font-mono font-normal">{sha} </span>}
          {title}
        </h3>
      )}
      {commit && (
        <div className="-mt-1.5 flex flex-col gap-1 text-xs text-muted">
          <span>
            {commit.author}
            {commit.committedAt && ` · ${formatClockTime(new Date(commit.committedAt))}`}
          </span>
          {commit.body && <p className="whitespace-pre-wrap break-words text-ink">{commit.body}</p>}
        </div>
      )}
      <FileDiffList
        changes={changes}
        groupName={sha ? `commit ${sha}` : title.toLowerCase()}
        isExpanded={(path) => isExpanded(sha ?? title, path)}
        onToggle={(path) => toggle(sha ?? title, path)}
      />
      {isCut && <p className={emptyClass}>Diff truncated</p>}
    </section>
  ))

import type { ReactNode } from 'react'

export const RowTitle = ({ name, children }: { name: ReactNode; children?: ReactNode }) => (
  <span className="flex min-w-0 flex-1 flex-col gap-1 md:flex-row md:items-center md:gap-3">
    <span className="truncate font-medium md:w-40 md:shrink-0">{name}</span>
    {children && <span className="flex flex-wrap items-center gap-x-3 gap-y-1">{children}</span>}
  </span>
)

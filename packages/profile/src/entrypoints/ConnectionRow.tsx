import { RowMenu, type RowMenuItem, rowClass, ServiceIcon } from '@spyria/ui'
import type { ReactNode } from 'react'

export const ConnectionRow = ({
  label,
  name,
  url,
  status,
  action,
  menuItems,
  children,
}: {
  label: string
  name: string
  url?: string
  status: ReactNode
  action?: ReactNode
  menuItems: readonly RowMenuItem[]
  children?: ReactNode
}) => (
  <li aria-label={label} className={rowClass}>
    <span className="flex w-40 items-center gap-2 font-medium">
      <ServiceIcon name={name} url={url} />
      <span className="truncate">{name}</span>
    </span>
    {status}
    <span className="ml-auto flex items-center gap-2">
      {action}
      {menuItems.length > 0 && <RowMenu label={`Actions for ${name}`} items={menuItems} />}
    </span>
    {children}
  </li>
)

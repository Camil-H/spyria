import { RowMenu, type RowMenuItem, RowTitle, rowClass, ServiceIcon } from '@spyria/ui'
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
    <ServiceIcon name={name} url={url} />
    <RowTitle name={name}>{status}</RowTitle>
    <span className="flex items-center gap-2">
      {action}
      {menuItems.length > 0 && <RowMenu label={`Actions for ${name}`} items={menuItems} />}
    </span>
    {children}
  </li>
)

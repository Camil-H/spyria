import { type ReactNode, useLayoutEffect, useRef } from 'react'

export const AllCheckbox = ({
  label,
  allowedCount,
  count,
  disabled,
  onChange,
}: {
  label: string
  allowedCount: number
  count: number
  disabled: boolean
  onChange?: (isAllowed: boolean) => void
}) => {
  const checkboxRef = useRef<HTMLInputElement>(null)
  const isPartlyAllowed = allowedCount > 0 && allowedCount < count
  useLayoutEffect(() => {
    if (checkboxRef.current) checkboxRef.current.indeterminate = isPartlyAllowed
  })
  return (
    <input
      ref={checkboxRef}
      type="checkbox"
      aria-label={label}
      title={label}
      disabled={disabled || count === 0}
      checked={count > 0 && allowedCount === count}
      onChange={() => onChange?.(allowedCount < count)}
    />
  )
}

export const RoleHeading = ({ name, children }: { name: string; children: ReactNode }) => (
  <span className="flex flex-col items-center gap-1">
    {name}
    {children}
  </span>
)

import { serviceBrandOf } from './service-brands.ts'

const iconSize = 16

export const ServiceIcon = ({ name, url }: { name: string; url?: string }) => {
  const logo = serviceBrandOf(name, url)?.logo
  return logo ? (
    <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0 fill-current text-ink">
      <path d={logo.path} />
    </svg>
  ) : (
    <span
      aria-hidden
      style={{ fontSize: Math.round(iconSize * 0.6) }}
      data-initial={[...name.trim()][0]?.toLocaleUpperCase() ?? ''}
      className="flex size-4 shrink-0 items-center justify-center rounded-sm bg-selected font-medium text-muted before:content-[attr(data-initial)]"
    />
  )
}

import { useEffect, useState } from 'react'
import {
  brandDomainOf,
  loadSimpleIconsBySlug,
  logoColorOf,
  type SimpleIconsBySlug,
  serviceBrandOf,
  simpleIconOfDomain,
} from './service-brands.ts'

const iconSize = 16
const iconClass = 'size-4 shrink-0'

const useSimpleIconsBySlug = (isWanted: boolean) => {
  const [iconsBySlug, setIconsBySlug] = useState<SimpleIconsBySlug>()
  useEffect(() => {
    if (!isWanted) return
    let isMounted = true
    loadSimpleIconsBySlug().then(
      (loaded) => isMounted && setIconsBySlug(loaded),
      () => undefined,
    )
    return () => {
      isMounted = false
    }
  }, [isWanted])
  return iconsBySlug
}

export const ServiceIcon = ({ name, url = '' }: { name: string; url?: string }) => {
  const logo = serviceBrandOf(name, url)?.logo
  const iconsBySlug = useSimpleIconsBySlug(!logo && brandDomainOf(url) !== '')
  const domainIcon = !logo && iconsBySlug ? simpleIconOfDomain(url, iconsBySlug) : undefined
  if (domainIcon)
    return (
      <span
        aria-hidden
        style={{ maskImage: `url(${domainIcon.file})`, color: logoColorOf(domainIcon) }}
        className={`${iconClass} bg-current text-ink mask-contain mask-center mask-no-repeat`}
      />
    )
  if (typeof logo === 'string')
    return (
      <img src={logo} alt="" width={iconSize} height={iconSize} className={`${iconClass} rounded-sm object-contain`} />
    )
  if (logo)
    return (
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        style={{ color: logoColorOf(logo) }}
        className={`${iconClass} fill-current text-ink`}
      >
        <path d={logo.path} />
      </svg>
    )
  return (
    <span
      aria-hidden
      style={{ fontSize: Math.round(iconSize * 0.6) }}
      data-initial={[...name.trim()][0]?.toLocaleUpperCase() ?? ''}
      className={`${iconClass} flex items-center justify-center rounded-sm bg-selected font-medium text-muted before:content-[attr(data-initial)]`}
    />
  )
}

import { buttonClass, focusRing } from '@spyria/ui'
import type { ComponentProps } from 'react'
import type { SsoPreset } from '../domain/sso.ts'

type BrandedProvider = Exclude<SsoPreset, 'oidc'>

const brandedButtonShape = `inline-flex h-10 items-center justify-center gap-2.5 rounded-full border px-3 text-sm pointer-coarse:min-h-11 disabled:cursor-not-allowed disabled:opacity-40 ${focusRing}`
const brandedButtonClasses: Record<BrandedProvider, string> = {
  google: `${brandedButtonShape} border-google-edge bg-google-surface font-google font-medium text-google-ink hover:bg-google-surface-hover disabled:hover:bg-google-surface`,
  microsoft: `${brandedButtonShape} border-microsoft-edge bg-microsoft-surface font-microsoft font-semibold text-microsoft-ink hover:bg-microsoft-surface-hover disabled:hover:bg-microsoft-surface`,
}

const GoogleMark = () => (
  <svg aria-hidden="true" viewBox="0 0 48 48" width="18" height="18">
    <path
      fill="#EA4335"
      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
    />
    <path
      fill="#4285F4"
      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
    />
    <path
      fill="#FBBC05"
      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
    />
    <path
      fill="#34A853"
      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
    />
  </svg>
)

const MicrosoftMark = () => (
  <svg aria-hidden="true" viewBox="0 0 21 21" width="21" height="21">
    <rect x="1" y="1" width="9" height="9" fill="#F25022" />
    <rect x="11" y="1" width="9" height="9" fill="#7FBA00" />
    <rect x="1" y="11" width="9" height="9" fill="#00A4EF" />
    <rect x="11" y="11" width="9" height="9" fill="#FFB900" />
  </svg>
)

const brandMarks: Record<BrandedProvider, () => React.JSX.Element> = { google: GoogleMark, microsoft: MicrosoftMark }

const isBranded = (provider: SsoPreset | undefined): provider is BrandedProvider =>
  provider === 'google' || provider === 'microsoft'

export const ProviderSignInButton = ({
  provider,
  label,
  className = '',
  ...button
}: Omit<ComponentProps<'button'>, 'children'> & { provider?: SsoPreset; label: string }) => {
  if (!isBranded(provider))
    return (
      <button {...button} className={`${buttonClass} ${className}`}>
        {label}
      </button>
    )
  const Mark = brandMarks[provider]
  return (
    <button {...button} className={`${brandedButtonClasses[provider]} ${className}`}>
      <Mark />
      <span>{label}</span>
    </button>
  )
}

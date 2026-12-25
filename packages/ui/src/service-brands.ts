import {
  type SimpleIcon,
  siAsana,
  siAtlassian,
  siElevenlabs,
  siFigma,
  siGithub,
  siGmail,
  siGooglecalendar,
  siGoogledocs,
  siGoogledrive,
  siGooglesheets,
  siGoogleslides,
  siHubspot,
  siNotion,
  siShopify,
  siSupabase,
  siVercel,
} from 'simple-icons'

export type ServiceBrand = { names: readonly string[]; hosts: readonly string[]; logo: SimpleIcon | string }

const markOf = (file: string) => `/service-marks/${file}`

export const serviceBrands: readonly ServiceBrand[] = [
  { names: ['gmail'], hosts: ['gmailmcp.googleapis.com'], logo: siGmail },
  { names: ['googledrive'], hosts: ['drivemcp.googleapis.com'], logo: siGoogledrive },
  { names: ['googlecalendar'], hosts: ['calendarmcp.googleapis.com'], logo: siGooglecalendar },
  { names: ['googledocs'], hosts: ['docsmcp.googleapis.com'], logo: siGoogledocs },
  { names: ['googlesheets'], hosts: ['sheetsmcp.googleapis.com'], logo: siGooglesheets },
  { names: ['googleslides'], hosts: ['slidesmcp.googleapis.com'], logo: siGoogleslides },
  {
    names: ['microsoft365', 'office365'],
    hosts: ['svc.cloud.microsoft', 'microsoft365.mcp.claude.com'],
    logo: markOf('microsoft-365.svg'),
  },
  { names: ['notion'], hosts: ['notion.com'], logo: siNotion },
  { names: ['slack'], hosts: ['slack.com'], logo: markOf('slack.svg') },
  { names: ['figma'], hosts: ['figma.com'], logo: siFigma },
  { names: ['atlassian', 'jira', 'confluence'], hosts: ['atlassian.com', 'atlassian.net'], logo: siAtlassian },
  { names: ['canva'], hosts: ['canva.com'], logo: markOf('canva.png') },
  { names: ['granola'], hosts: ['granola.ai'], logo: markOf('granola.png') },
  { names: ['asana'], hosts: ['asana.com'], logo: siAsana },
  { names: ['salesforce'], hosts: ['salesforce.com', 'force.com'], logo: markOf('salesforce.svg') },
  { names: ['shopify'], hosts: ['shopify.com', 'myshopify.com'], logo: siShopify },
  { names: ['hubspot'], hosts: ['hubspot.com'], logo: siHubspot },
  { names: ['firecrawl'], hosts: ['firecrawl.dev'], logo: markOf('firecrawl.png') },
  { names: ['supabase'], hosts: ['supabase.com'], logo: siSupabase },
  { names: ['elevenlabs'], hosts: ['elevenlabs.io'], logo: siElevenlabs },
  { names: ['vercel'], hosts: ['vercel.com'], logo: siVercel },
  { names: ['github'], hosts: ['github.com', 'githubcopilot.com'], logo: siGithub },
]

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).hostname.toLowerCase() : '')

const isOnHost = (hostname: string) => (host: string) => hostname === host || hostname.endsWith(`.${host}`)

const compactNameOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '')

export const serviceBrandOf = (name: string, url = '') => {
  const hostname = hostOf(url)
  const compactName = compactNameOf(name)
  return (
    serviceBrands.find((brand) => brand.hosts.some(isOnHost(hostname))) ??
    serviceBrands.find((brand) => brand.names.some((brandName) => compactName.includes(brandName)))
  )
}

const mcpSubdomain = 'mcp'
const hostingDomains = new Set([
  'codesandbox.io',
  'deno.dev',
  'deno.net',
  'github.io',
  'gitlab.io',
  'gitpod.io',
  'glitch.me',
  'koyeb.app',
  'modal.run',
  'netlify.app',
  'ngrok.app',
  'ngrok.io',
  'railway.app',
  'replit.app',
  'stackblitz.io',
  'tailscale.net',
  'vercel.app',
  'windsurf.build',
])
const countryEndingPattern = /^[a-z]{2}$/
const countrySecondLevels = new Set(['ac', 'co', 'com', 'edu', 'go', 'gob', 'gov', 'ne', 'net', 'or', 'org'])

const isCountrySecondLevel = (domainName: string, ending: string) =>
  countryEndingPattern.test(ending) && countrySecondLevels.has(domainName)

export const brandDomainOf = (url: string) => {
  const labels = hostOf(url).split('.')
  const brandLabels = labels[0] === mcpSubdomain ? labels.slice(1) : labels
  const [domainName = '', ...ending] = brandLabels
  const [topLevel = ''] = ending
  const isHostedDeployment = brandLabels !== labels && hostingDomains.has(brandLabels.join('.'))
  const isBrandDomain =
    ending.length === 1 &&
    /[a-z]/.test(domainName) &&
    !isCountrySecondLevel(domainName, topLevel) &&
    !isHostedDeployment
  return isBrandDomain ? domainName : ''
}

type SimpleIconFile = { slug: string; hex: string; file: string }

export type SimpleIconsBySlug = ReadonlyMap<string, SimpleIconFile>

const simpleIconFilesPath = '/simple-icons/'
const simpleIconHexBySlugPath = `${simpleIconFilesPath}hex-by-slug.json`

export const simpleIconsBySlugOf = (hexBySlug: Readonly<Record<string, string>>): SimpleIconsBySlug =>
  new Map(
    Object.entries(hexBySlug).map(([slug, hex]) => [slug, { slug, hex, file: `${simpleIconFilesPath}${slug}.svg` }]),
  )

const fetchSimpleIconHexBySlug = async () => {
  const response = await fetch(simpleIconHexBySlugPath)
  if (!response.ok) throw new Error(`simple icons index answered ${response.status}`)
  const hexBySlug: Record<string, string> = await response.json()
  return hexBySlug
}

export const simpleIconOfDomain = (url: string, iconsBySlug: SimpleIconsBySlug) => {
  const brandDomain = brandDomainOf(url)
  return brandDomain ? iconsBySlug.get(brandDomain) : undefined
}

let loadingSimpleIcons: Promise<SimpleIconsBySlug> | undefined

export const loadSimpleIconsBySlug = () => {
  loadingSimpleIcons ??= fetchSimpleIconHexBySlug().then(simpleIconsBySlugOf, (error: unknown) => {
    loadingSimpleIcons = undefined
    throw error
  })
  return loadingSimpleIcons
}

const darkestShownLuminance = 0.05

const luminanceOf = (hex: string) => {
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

export const logoColorOf = ({ hex }: { hex: string }) =>
  luminanceOf(hex) < darkestShownLuminance ? undefined : `#${hex}`

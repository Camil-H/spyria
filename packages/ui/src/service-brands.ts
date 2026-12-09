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

export type ServiceBrand = { names: readonly string[]; hosts: readonly string[]; logo: SimpleIcon | null }

const serviceBrands: readonly ServiceBrand[] = [
  { names: ['gmail'], hosts: ['gmailmcp.googleapis.com'], logo: siGmail },
  { names: ['googledrive'], hosts: ['drivemcp.googleapis.com'], logo: siGoogledrive },
  { names: ['googlecalendar'], hosts: ['calendarmcp.googleapis.com'], logo: siGooglecalendar },
  { names: ['googledocs'], hosts: ['docsmcp.googleapis.com'], logo: siGoogledocs },
  { names: ['googlesheets'], hosts: ['sheetsmcp.googleapis.com'], logo: siGooglesheets },
  { names: ['googleslides'], hosts: ['slidesmcp.googleapis.com'], logo: siGoogleslides },
  { names: ['microsoft365', 'office365'], hosts: ['svc.cloud.microsoft', 'microsoft365.mcp.claude.com'], logo: null },
  { names: ['notion'], hosts: ['notion.com'], logo: siNotion },
  { names: ['slack'], hosts: ['slack.com'], logo: null },
  { names: ['figma'], hosts: ['figma.com'], logo: siFigma },
  { names: ['atlassian', 'jira', 'confluence'], hosts: ['atlassian.com', 'atlassian.net'], logo: siAtlassian },
  { names: ['canva'], hosts: ['canva.com'], logo: null },
  { names: ['granola'], hosts: ['granola.ai'], logo: null },
  { names: ['asana'], hosts: ['asana.com'], logo: siAsana },
  { names: ['salesforce'], hosts: ['salesforce.com', 'force.com'], logo: null },
  { names: ['shopify'], hosts: ['shopify.com', 'myshopify.com'], logo: siShopify },
  { names: ['hubspot'], hosts: ['hubspot.com'], logo: siHubspot },
  { names: ['firecrawl'], hosts: ['firecrawl.dev'], logo: null },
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

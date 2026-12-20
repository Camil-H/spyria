const templateUrl = new URL(
  '../../../../deploy/tofu/modules/shared/runtime-host/cloud-init.yaml.tftpl',
  import.meta.url,
)
const placeholders = ['name', 'claim_url', 'host_image'] as const

export type CloudInitValues = Record<(typeof placeholders)[number], string>

export const cloudInitTemplate = () => Bun.file(templateUrl).text()

export const renderCloudInit = (template: string, values: CloudInitValues) =>
  placeholders.reduce(
    (rendered, placeholder) => rendered.replaceAll(`\${${placeholder}}`, values[placeholder]),
    template,
  )

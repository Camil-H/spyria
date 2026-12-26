const entities: Record<string, string> = { '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }

export const unescapeXml = (text: string) =>
  text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&(quot|apos|lt|gt|amp);/g, (entity) => entities[entity] ?? entity)

export const attributeOf = (tag: string, name: string) =>
  unescapeXml(new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? '')

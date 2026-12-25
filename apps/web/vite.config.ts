import { cp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const serverUrl = process.env.SPYRIA_SERVER_URL ?? 'http://localhost:3000'
const compressedFilePattern = /\.(js|css|html|svg|json)$/
const gzipped = promisify(gzip)
const brotliCompressed = promisify(brotliCompress)

const simpleIconFilesPath = '/simple-icons/'
const simpleIconHexBySlugFile = 'hex-by-slug.json'
const simpleIconFilePattern = /^\/[a-z0-9]+\.svg$/
const requireFromWeb = createRequire(import.meta.url)
const simpleIconsFolder = join(dirname(requireFromWeb.resolve('simple-icons')), 'icons')

const simpleIconHexBySlug = async () => {
  const icons: { slug: string; hex: string }[] = JSON.parse(
    await readFile(requireFromWeb.resolve('simple-icons/icons.json'), 'utf8'),
  )
  return JSON.stringify(Object.fromEntries(icons.map(({ slug, hex }) => [slug, hex])))
}

const simpleIconFiles = (): Plugin => ({
  name: 'spyria-simple-icon-files',
  configureServer: (server) => {
    server.middlewares.use(simpleIconFilesPath, (request, response, next) => {
      const fileName = request.url ?? ''
      if (fileName === `/${simpleIconHexBySlugFile}`)
        return simpleIconHexBySlug().then((hexBySlug) => {
          response.setHeader('content-type', 'application/json')
          response.end(hexBySlug)
        }, next)
      if (!simpleIconFilePattern.test(fileName)) return next()
      readFile(join(simpleIconsFolder, fileName)).then(
        (icon) => {
          response.setHeader('content-type', 'image/svg+xml')
          response.end(icon)
        },
        () => next(),
      )
    })
  },
  generateBundle: async function () {
    this.emitFile({
      type: 'asset',
      fileName: `${simpleIconFilesPath.slice(1)}${simpleIconHexBySlugFile}`,
      source: await simpleIconHexBySlug(),
    })
  },
  writeBundle: async ({ dir = '' }) => {
    await cp(simpleIconsFolder, join(dir, simpleIconFilesPath), { recursive: true })
  },
})

const precompressedAssets = (): Plugin => ({
  name: 'spyria-precompressed-assets',
  apply: 'build',
  writeBundle: async ({ dir = '' }, bundle) => {
    const paths = Object.keys(bundle)
      .filter((fileName) => compressedFilePattern.test(fileName))
      .map((fileName) => join(dir, fileName))
    await Promise.all(
      paths.map(async (path) => {
        const content = await readFile(path)
        await writeFile(`${path}.gz`, await gzipped(content, { level: 9 }))
        await writeFile(
          `${path}.br`,
          await brotliCompressed(content, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
        )
      }),
    )
  },
})

export default defineConfig({
  plugins: [
    tailwindcss(),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    simpleIconFiles(),
    precompressedAssets(),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/auth': serverUrl,
      '/health': serverUrl,
      '/gateway-oauth': serverUrl,
      '/api': { target: serverUrl, ws: true },
      '^/host$': { target: serverUrl, ws: true },
      '^/host\\.sh$': serverUrl,
    },
  },
})

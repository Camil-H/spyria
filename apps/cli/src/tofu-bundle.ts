import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const tofuBundleName = 'spyria-tofu.json'
const bundleFolder = 'tofu'
const bundlePathPattern = /^(examples|modules)\/[A-Za-z0-9_./-]+$/

export type TofuBundleFiles = Record<string, string>

export const tofuBundleFilesOf = (bundle: Uint8Array) =>
  (JSON.parse(new TextDecoder().decode(bundle)) as { files: TofuBundleFiles }).files

export const withModuleSources = (example: string, sourceOf: (module: string) => string) =>
  example.replace(
    /source(\s*)= "\.\.\/\.\.\/modules\/([^"]+)"/g,
    (_, spacing, module) => `source${spacing}= "${sourceOf(module)}"`,
  )

export const bundledRootModuleOf = (files: TofuBundleFiles, cloud: string, version: string) => {
  const example = files[`examples/${cloud}/main.tf`]
  if (!example) throw new Error(`The OpenTofu bundle of Spyria ${version} has no root module for ${cloud}`)
  return withModuleSources(example, (module) => `./${bundleFolder}/modules/${module}`)
}

export const bundledLockfileOf = (files: TofuBundleFiles, cloud: string) =>
  files[`examples/${cloud}/.terraform.lock.hcl`]

export const writeLockfile = (folder: string, lockfile: string) =>
  writeFileSync(join(folder, '.terraform.lock.hcl'), lockfile)

export const removeTofuBundle = (folder: string) => rmSync(join(folder, bundleFolder), { recursive: true, force: true })

export const writeTofuBundle = (folder: string, files: TofuBundleFiles) => {
  const outside = Object.keys(files).find((path) => !bundlePathPattern.test(path) || path.split('/').includes('..'))
  if (outside !== undefined) throw new Error(`The OpenTofu bundle holds a file outside its folders: ${outside}`)
  removeTofuBundle(folder)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, bundleFolder, path)), { recursive: true })
    writeFileSync(join(folder, bundleFolder, path), content)
  }
}

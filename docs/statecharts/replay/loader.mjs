// Node resolve hook for replaying an app's real TypeScript files without installing anything:
// maps "@/x" to <src>/x, adds the .ts/.tsx/index.ts extension Next.js code leaves off, and swaps
// selected real files for fakes. Data: { src: absolute path, swaps: { realAbsolutePath: fakeAbsolutePath },
// specifiers: { 'bare-specifier': fakeAbsolutePath } }. 'server-only' always resolves to an empty module,
// because the real package throws outside a React Server Components build.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

let config = { src: '', swaps: {}, specifiers: {} }
export function initialize(data) {
  config = {
    src: data.src,
    swaps: Object.fromEntries(Object.entries(data.swaps || {}).map(([k, v]) => [path.normalize(k), v])),
    specifiers: data.specifiers || {},
  }
}

const EMPTY_MODULE = 'data:text/javascript,export {}'

const candidates = (base) => [base, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}.js`, path.join(base, 'index.ts')]

function locate(base) {
  for (const file of candidates(base)) if (fs.existsSync(file) && fs.statSync(file).isFile()) return file
  return null
}

export async function resolve(specifier, context, next) {
  if (specifier === 'server-only') return { url: EMPTY_MODULE, shortCircuit: true }
  if (config.specifiers[specifier]) return { url: pathToFileURL(config.specifiers[specifier]).href, shortCircuit: true }
  let base = null
  if (specifier.startsWith('@/')) base = path.join(config.src, specifier.slice(2))
  else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:'))
    base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
  if (base) {
    const file = locate(base)
    if (file) {
      const swapped = config.swaps[path.normalize(file)]
      return { url: pathToFileURL(swapped || file).href, shortCircuit: true }
    }
  }
  return next(specifier, context)
}

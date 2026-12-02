// Stand-in for next/headers: cookies() and headers() read what the test put in the world.
import { world } from '../world.mjs'

export async function cookies() {
  return {
    get: (name) => (world.cookies.has(name) ? { name, value: world.cookies.get(name) } : undefined),
    getAll: () => [...world.cookies].map(([name, value]) => ({ name, value })),
    has: (name) => world.cookies.has(name),
    set: (name, value) => world.cookies.set(typeof name === 'string' ? name : name.name, typeof name === 'string' ? value : name.value),
    delete: (name) => world.cookies.delete(typeof name === 'string' ? name : name.name),
  }
}

export async function headers() {
  return new Headers(world.headers)
}

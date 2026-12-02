// Stand-in for next/navigation: redirect() and notFound() throw, as they do in Next, so a test can
// assert that a guard stopped the request.
export class RedirectSignal extends Error {
  constructor(to) {
    super(`redirect:${to}`)
    this.to = to
  }
}
export class NotFoundSignal extends Error {
  constructor() {
    super('notFound')
  }
}
export function redirect(to) {
  throw new RedirectSignal(to)
}
export function notFound() {
  throw new NotFoundSignal()
}

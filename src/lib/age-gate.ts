/** localStorage key that remembers a visitor said they are 21 or older. */
export const AGE_VERIFIED_KEY = 'untamed-age-verified'

/**
 * Runs before the page paints (app/layout.tsx): if this browser already
 * answered the age question, mark <html> so the gate's loading screen is never
 * shown. Without it a returning visitor saw a black screen and a spinner on
 * every page load until the app's JavaScript had started. Storage access is
 * wrapped because some browsers refuse it outright.
 */
export const AGE_GATE_PREFLIGHT = `try{if(localStorage.getItem('${AGE_VERIFIED_KEY}')==='true')document.documentElement.setAttribute('data-age-verified','')}catch(e){}`

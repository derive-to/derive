/* Theme control for the public marketing pages.
 *
 * The stored choice is one of "dark", "light" or "system"; with none stored a
 * page is dark unless it declares data-default-theme="light". A small inline
 * script in each page's <head> applies the resolved class before first paint,
 * so this file only has to keep the button and the class in step afterwards.
 *
 * Pages that need to react to a theme change (a canvas that paints its own
 * colours, for instance) listen for the "derive:theme" event on document
 * rather than reaching into this file.
 */
;(() => {
  const KEY = "derive-theme"
  const ORDER = ["dark", "light", "system"]
  const sysLight = matchMedia("(prefers-color-scheme: light)")
  const button = document.querySelector("[data-theme-toggle]")
  const favicons = document.querySelectorAll("[data-theme-favicon]")

  // Search crawlers see the dark default hrefs in the document. Browsers swap
  // to the white variants only when their own chrome is dark; the site's stored
  // theme is intentionally irrelevant to the tab-strip contrast.
  const applyFavicons = () => {
    for (const icon of favicons) {
      const lightHref = icon.getAttribute("href")
      const darkHref = icon.getAttribute("data-dark-href")
      if (lightHref && !icon.getAttribute("data-light-href"))
        icon.setAttribute("data-light-href", lightHref)
      icon.setAttribute(
        "href",
        sysLight.matches
          ? (icon.getAttribute("data-light-href") ?? lightHref)
          : (darkHref ?? lightHref),
      )
    }
  }

  const mode = () => {
    let stored = null
    try {
      stored = localStorage.getItem(KEY)
    } catch {}
    if (stored === "light" || stored === "dark" || stored === "system") return stored
    // Nothing chosen yet: the page's own default (Site.astro's defaultTheme), else dark.
    return document.documentElement.dataset.defaultTheme === "light" ? "light" : "dark"
  }

  const apply = () => {
    const current = mode()
    const light = current === "light" || (current === "system" && sysLight.matches)
    const classes = document.documentElement.classList
    classes.toggle("light", light)
    classes.toggle("dark", !light)
    if (button) {
      button.dataset.mode = current
      button.setAttribute("aria-label", `Theme: ${current}`)
      button.title = `Theme: ${current}`
    }
    document.dispatchEvent(new CustomEvent("derive:theme", { detail: { light, mode: current } }))
  }

  button?.addEventListener("click", () => {
    const next = ORDER[(ORDER.indexOf(mode()) + 1) % ORDER.length]
    try {
      localStorage.setItem(KEY, next)
    } catch {}
    apply()
  })

  sysLight.addEventListener("change", () => {
    applyFavicons()
    if (mode() === "system") apply()
  })

  applyFavicons()
  apply()
})()

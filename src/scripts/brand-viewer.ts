const root = document.querySelector<HTMLElement>('[data-identity]')
if (root) {
  const tools = root.querySelector<HTMLElement>('.tools')!
  const previews = root.querySelector<HTMLElement>('.previews')!
  const figures = previews.querySelectorAll<HTMLElement>('[data-layout]')
  const lines = tools.querySelector<HTMLInputElement>('[name="lines"]')!
  const paint = tools.querySelector<HTMLSelectElement>('[name="paint"]')!
  function updateLogo() {
    const layout = tools.querySelector<HTMLInputElement>(
      'input[name="layout"]:checked',
    )!.value
    const ink = paint.value
    previews.dataset.ink = ['-white', '-reverse'].includes(ink)
      ? 'dark'
      : 'light'
    previews.dataset.lines = String(lines.checked)
    for (const fig of figures) {
      fig.hidden = fig.dataset.layout !== layout
      if (fig.hidden) continue
      const src = '/brand/acecore-' + layout + ink + '.svg'
      const image = fig.querySelector<HTMLImageElement>('img')!
      if (image.getAttribute('src') !== src) image.src = src
      fig.querySelector<HTMLAnchorElement>('.save')!.href = src
      const square = fig.querySelector<HTMLAnchorElement>('.square')
      if (square) square.href = '/brand/acecore-stacked-500' + ink + '.svg'
    }
  }
  tools.addEventListener('change', updateLogo)
  updateLogo()
  tools.hidden = false

  const links = Array.from(
    root.querySelectorAll<HTMLAnchorElement>('.sheet-list a'),
  )
  const select = root.querySelector<HTMLSelectElement>('.choose-sheet')!
  const preview = root.querySelector<HTMLAnchorElement>('.enlarge')!
  const thumbnail = preview.querySelector('img')!
  const dialog = root.querySelector('dialog')!
  const paper = dialog.querySelector<HTMLElement>('.paper')!
  const drawing = paper.querySelector('img')!
  const fit = dialog.querySelector<HTMLButtonElement>('[data-zoom="fit"]')!
  const plus = dialog.querySelector<HTMLButtonElement>('[data-zoom="in"]')!
  const minus = dialog.querySelector<HTMLButtonElement>('[data-zoom="out"]')!

  function choose(index: number) {
    links.forEach((link, i) => {
      if (i === index) link.setAttribute('aria-current', 'true')
      else link.removeAttribute('aria-current')
    })
    select.selectedIndex = index
    const url = links[index].href
    thumbnail.alt = links[index].querySelectorAll('span')[1].textContent ?? ''
    preview.href = url
    thumbnail.src = url
  }
  const plainClick = (event: MouseEvent) =>
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    event.button === 0

  links.forEach((link, index) =>
    link.addEventListener('click', (event) => {
      if (!plainClick(event)) return
      event.preventDefault()
      choose(index)
    }),
  )
  select.addEventListener('change', () => choose(select.selectedIndex))
  choose(Math.max(0, select.selectedIndex))
  select.hidden = false
  root.classList.add('interactive')

  let zoom = 1
  function resize(next: number) {
    const x =
      (paper.scrollLeft + paper.clientWidth / 2) /
      Math.max(1, paper.scrollWidth)
    const y =
      (paper.scrollTop + paper.clientHeight / 2) /
      Math.max(1, paper.scrollHeight)
    zoom = Math.min(6, Math.max(1, next))
    drawing.style.width =
      Math.min(paper.clientWidth, (paper.clientHeight * 1680) / 1188) * zoom +
      'px'
    fit.textContent = Math.round(zoom * 100) + '%'
    minus.disabled = zoom === 1
    plus.disabled = zoom === 6
    paper.scrollLeft = paper.scrollWidth * x - paper.clientWidth / 2
    paper.scrollTop = paper.scrollHeight * y - paper.clientHeight / 2
  }
  preview.addEventListener('click', (event) => {
    if (!plainClick(event) || !dialog.showModal) return
    event.preventDefault()
    dialog.querySelector('#drawing-name')!.textContent = thumbnail.alt
    dialog.querySelector<HTMLAnchorElement>('.original')!.href = preview.href
    drawing.alt = thumbnail.alt
    drawing.src = preview.href
    dialog.showModal()
    resize(1)
  })
  plus.addEventListener('click', () => resize(zoom + 0.5))
  minus.addEventListener('click', () => resize(zoom - 0.5))
  fit.addEventListener('click', () => resize(1))
  dialog
    .querySelector('[data-close]')!
    .addEventListener('click', () => dialog.close())
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close()
  })
  window.addEventListener('resize', () => {
    if (dialog.open) resize(zoom)
  })
  window.addEventListener('pageshow', () => {
    updateLogo()
    choose(select.selectedIndex)
  })
}

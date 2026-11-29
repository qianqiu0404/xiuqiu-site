import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import { parse, NodeTypes } from '@vue/compiler-dom'
import { renderToString } from '@vue/server-renderer'
import vue from '@vitejs/plugin-vue'
import { createServer } from 'vite'
import { createRenderer, createSSRApp, h } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { agreementView, compareReports, filterCases, LABEL_NAMES } from '../public/answer-check-demo/model.js'
import { filterAlerts } from '../public/watch-demo/model.js'
import { escapeHtml } from '../shared/site.ts'
import {
  adjacentProjectId, filterResumeProjects, normalizeCategory, projectIdFromHash,
} from '../src/features/resume/presentation.ts'

const resumeDir = new URL('../src/features/resume/', import.meta.url)
const publicDir = new URL('../public/', import.meta.url)
const records = JSON.parse(readFileSync(new URL('records.json', resumeDir)))
const demoHref = '/mini-exchange-demo/index.html'
const demoDataPrefix = 'window.DEMO_DATA = JSON.parse('
const answerCheckDir = new URL('answer-check-demo/', publicDir)
const memoryDir = new URL('memory-demo/', publicDir)
const watchDir = new URL('watch-demo/', publicDir)
const actionsDir = new URL('actions-demo/', publicDir)
const retrievalDir = new URL('retrieval-demo/', publicDir)
const journeyDir = new URL('journey-demo/', publicDir)
const readBundle = dir => JSON.parse(readFileSync(new URL('data/bundle.json', dir), 'utf8'))
const answerCheckBundle = readBundle(answerCheckDir)
const memoryBundle = readBundle(memoryDir)
const watchBundle = readBundle(watchDir)
const actionsBundle = readBundle(actionsDir)
const retrievalBundle = readBundle(retrievalDir)
let page
let notes
let router
let onDialogKey
let server
let ResumePage

before(async () => {
  // Evaluate Vue's client render function in Node so tests can activate its real controls.
  const vuePlugin = vue({ template: { compilerOptions: { hoistStatic: false } } })
  const transform = vuePlugin.transform
  vuePlugin.transform = function (source, id, options) {
    return transform.call(this, source, id, { ...options, ssr: false })
  }
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    plugins: [vuePlugin],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: 'custom',
  })
  const pageModule = await server.ssrLoadModule('/src/features/resume/pages/ResumePage.vue')
  ResumePage = pageModule.default
  const { useResume } = await server.ssrLoadModule('/src/features/resume/useResume.ts')
  router = createResumeRouter()
  const app = createSSRApp({
    setup() {
      onDialogKey = useResume().onDialogKey
      return () => h(ResumePage)
    },
  }).use(router)
  await router.push('/')
  page = parse(await renderToString(app), { parseMode: 'html' })

  const { loadProjectNotes } = await server.ssrLoadModule('/src/features/resume/data.ts')
  notes = await loadProjectNotes()
})

after(async () => { await server?.close() })

function createResumeRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: ResumePage, alias: ['/intel', '/radar', '/articles'] }],
  })
}

function attribute(element, name) {
  return element?.props?.find(prop => prop.type === NodeTypes.ATTRIBUTE && prop.name === name)?.value?.content
}

function elements(node, matches) {
  return (node?.children ?? [])
    .filter(child => child.type === NodeTypes.ELEMENT)
    .flatMap(child => [...(matches(child) ? [child] : []), ...elements(child, matches)])
}

function withClass(name) {
  return node => attribute(node, 'class')?.split(/\s+/).includes(name)
}

function textOf(node, skipHidden = false) {
  if (!node || (skipHidden && attribute(node, 'aria-hidden') === 'true')) return ''
  if (node.type === NodeTypes.TEXT) return node.content
  return node.children?.map(child => textOf(child, skipHidden)).join('') ?? ''
}

function text(node, skipHidden = false) {
  return textOf(node, skipHidden).replace(/\s+/g, ' ').trim()
}

function section(id) {
  const [element] = elements(page, node => node.tag === 'section' && attribute(node, 'id') === id)
  assert.ok(element, `Missing #${id} section`)
  return element
}

function featuredCards() {
  return elements(section('selected'), withClass('selected-card'))
}

function featuredTitleButton(card) {
  const [heading] = elements(card, node => node.tag === 'h3')
  const buttons = elements(heading, node => node.tag === 'button')
  assert.equal(buttons.length, 1)
  return buttons[0]
}

function featuredCard(id) {
  const card = featuredCards().find(card => attribute(featuredTitleButton(card), 'data-open') === id)
  assert.ok(card, `Missing featured card for ${id}`)
  return card
}

function assertDemoLink(container) {
  const links = elements(container, node => node.tag === 'a' && attribute(node, 'href') === demoHref)
  assert.equal(links.length, 1, 'Expected one real link to the bundled demo')
  assert.equal(text(links[0]), '打开诊断演示 ↗')
  assert.equal(text(links[0], true), '打开诊断演示')
}

function readFiles(dir) {
  const root = fileURLToPath(dir)
  return new Map(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name)
      const bytes = readFileSync(path)
      const content = !bytes.includes(0) && isUtf8(bytes) ? bytes.toString('utf8') : null
      return [relative(root, path), content]
    }))
}

function parseDemoData(source) {
  const script = source.trimEnd()
  assert.ok(script.startsWith(demoDataPrefix) && script.endsWith(');'), 'Invalid demo data.js wrapper')
  return JSON.parse(JSON.parse(script.slice(demoDataPrefix.length, -2)))
}

// Minimal document for running the bundled demo scripts without a browser dependency.
class DemoNode extends EventTarget {
  children = []
  dataset = {}
  attributes = new Map()

  constructor(tag, value, ownerDocument) {
    super()
    this.tag = tag
    this.value = value
    this.ownerDocument = ownerDocument
  }

  get textContent() {
    return this.value ?? this.children.map(child => child.textContent).join(' ')
  }

  set textContent(value) { this.value = value }
  setAttribute(name, value) { this.attributes.set(name, value) }
  append(...children) { this.children.push(...children) }
  replaceChildren(...children) { this.children = children }
  focus() { this.ownerDocument.activeElement = this }

  descendants() {
    return this.children.flatMap(child => [child, ...child.descendants()])
  }

  querySelector(selector) {
    return this.descendants().find(node => selector.startsWith('.')
      ? node.className?.split(' ').includes(selector.slice(1))
      : node.tag === selector)
  }
}

function renderDemoRoute(hash) {
  const dir = new URL('mini-exchange-demo/', publicDir)
  const html = parse(readFileSync(new URL('index.html', dir), 'utf8'), { parseMode: 'html' })
  const document = {
    activeElement: null,
    getElementById: id => entry[id],
    createElement: tag => new DemoNode(tag, undefined, document),
    createTextNode: value => new DemoNode('#text', value, document),
  }
  const app = document.createElement('main')
  const entry = { app, banner: document.createElement('p'), skip: document.createElement('a') }
  const window = Object.assign(new EventTarget(), { location: { hash }, scrollTo() {} })
  const context = createContext({ Node: DemoNode, window, document })
  for (const script of elements(html, node => node.tag === 'script')) {
    const src = attribute(script, 'src')
    runInContext(readFileSync(new URL(src, dir), 'utf8'), context, { filename: src })
  }
  return {
    app, banner: entry.banner, realData: window.REAL_DATA, document,
    navigate(href) {
      window.location.hash = href
      window.dispatchEvent(new Event('hashchange'))
    },
  }
}

function assertDemoFiles(files) {
  function requireFile(path) {
    assert.ok(files.has(path), `Missing demo file: ${path}`)
    return files.get(path)
  }
  const entry = 'index.html'
  const html = parse(requireFile(entry), { parseMode: 'html' })
  const pageUrl = new URL(`https://example.invalid${demoHref}`)
  const demoPath = new URL('.', pageUrl).pathname
  for (const node of elements(html, node => ['script', 'link', 'object'].includes(node.tag))) {
    const attributeName = { script: 'src', link: 'href', object: 'data' }[node.tag]
    const reference = attribute(node, attributeName)
    if (!reference) continue
    const url = new URL(reference, pageUrl)
    assert.ok(url.origin === pageUrl.origin && url.pathname.startsWith(demoPath), `Demo asset must be bundled: ${reference}`)
    requireFile(decodeURIComponent(url.pathname.slice(demoPath.length)))
  }

  const indexPath = 'data/index.json'
  const index = JSON.parse(requireFile(indexPath))
  const bundled = parseDemoData(requireFile('data.js'))
  assert.deepEqual(bundled.index, index, 'Demo data.js index differs from data/index.json')
  for (const scenario of index.scenarios) {
    for (const example of scenario.cases) {
      for (const { file } of example.runs) {
        const saved = JSON.parse(requireFile(`data/${file}`))
        assert.ok(Object.hasOwn(bundled.runs, file), `Missing bundled demo replay: ${file}`)
        assert.deepEqual(bundled.runs[file], saved, `Bundled demo replay differs from data/${file}`)
      }
    }
  }
}

function assertPublicPrivacy(files) {
  const rules = [
    ['local absolute path', /(?:file:\/\/|~\/(?:\.[\w-]+|[\w-]+)\/|\/(?:Users|Volumes|home|private|opt|tmp|var|root|etc|mnt|srv|usr)\/[^\s/<>"`\\]+|\b[a-z]:[\\/]+[\w.-]+(?:[\\/]+[\w .-]+)+)/i],
    ['local hostname', /\blocalhost\b|\b(?:[a-z0-9-]+\.)+(?:local|internal|lan|corp|home\.arpa)\b|(?:https?|wss?):\/\/[a-z][a-z0-9-]*(?=[:/?#\s"'`<>\\]|$)/i],
    ['one-off authorization note', /仅限本卡|(?:Owner|负责人)\s*(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s*)?(?:(?:事先|先|提前|另行)\s*)?(?:批准|授权)|(?:批准|授权)[^\n\\]{0,24}(?:仅限|只限|本卡|本次)/i],
  ]
  const findings = []
  for (const [path, value] of files) {
    if (value === null) continue
    for (const [label, pattern] of rules) {
      if (pattern.test(value)) findings.push(`${path}: ${label}`)
    }
    const addresses = value.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b|(?<![\w:])[a-f\d.]*:[a-f\d:.]+/gi) ?? []
    if (addresses.some(address => isIP(address))) findings.push(`${path}: IP address`)
  }
  assert.deepEqual(findings, [], `Public privacy check failed:\n${findings.join('\n')}`)
}

test('reviewed catalog is complete and every record has a public summary', () => {
  const ids = records.map(project => project.id)
  assert.equal(records.length, 35)
  assert.equal(new Set(ids).size, 35)
  assert.deepEqual(Object.keys(notes).sort(), [...ids].sort())
  assert.deepEqual(records.filter(project => project.kind === 'team').map(project => project.id).sort(), ['qai', 'saas', 'theai'])

  const catalog = section('catalog')
  const cards = elements(catalog, withClass('catalog-card'))
  assert.deepEqual(cards.map(card => attribute(elements(card, node => node.tag === 'button')[0], 'data-open')), ids)
  const [heading] = elements(catalog, node => node.tag === 'h2')
  assert.equal(text(elements(heading, node => node.tag === 'sup')[0]), '35')
  const filters = elements(catalog, node => attribute(node, 'data-category-filter') !== undefined)
  for (const filter of filters) {
    const category = attribute(filter, 'data-category-filter')
    const [count] = elements(filter, node => node.tag === 'span')
    assert.equal(text(count), String(filterResumeProjects(records, category, true, '').length))
  }
})

test('category, historical visibility and search compose without changing catalog order', () => {
  assert.deepEqual(filterResumeProjects(records, 'all', true, ''), records)
  const engineering = filterResumeProjects(records, 'engineering', false, '')
  assert.ok(engineering.length > 0)
  assert.ok(engineering.every(project => project.category === 'engineering' && !project.history))
  assert.deepEqual(filterResumeProjects(records, 'all', true, '私有').map(project => project.id), ['wildheart'])
  assert.deepEqual(filterResumeProjects(records, 'all', true, '团队业务').map(project => project.id).sort(), ['qai', 'saas', 'theai'])
  assert.ok(filterResumeProjects(records, 'all', true, ' TYPESCRIPT ').length > 0)
  assert.deepEqual(filterResumeProjects(records, 'engineering', true, '知识地图'), [])
  assert.deepEqual(filterResumeProjects(records, 'all', true, 'unmatched-search-query'), [])
})

test('shared filters and detail hashes accept only known keys, including malformed encodings', () => {
  assert.equal(normalizeCategory('engineering', records), 'engineering')
  for (const category of [undefined, ['engineering'], 'unknown', '<script>']) assert.equal(normalizeCategory(category, records), 'all')
  assert.equal(projectIdFromHash('#project/wildheart', records), 'wildheart')
  assert.equal(projectIdFromHash('#project/%73aas', records), 'saas')
  for (const hash of ['#catalog', '#project/missing', '#project/%zz', '#project/__proto__']) assert.equal(projectIdFromHash(hash, records), null)
})

test('detail navigation wraps in the same order as the complete catalog', () => {
  assert.equal(adjacentProjectId(records, records[0].id, -1), records.at(-1).id)
  assert.equal(adjacentProjectId(records, records.at(-1).id, 1), records[0].id)
  assert.equal(adjacentProjectId(records, records[2].id, 1), records[3].id)
  assert.equal(adjacentProjectId([], '', 1), '')
})

test('rendered reading routes expose the section and topics as headings', () => {
  const tracks = elements(page, withClass('tracks'))[0]
  assert.ok(tracks)
  assert.deepEqual(
    elements(tracks, node => /^h[1-6]$/.test(node.tag)).map(node => [node.tag, text(node, true)]),
    [
      ['h2', '一条主线'],
      ['h3', '1回答有依据'],
      ['h3', '2出了问题查得出'],
      ['h3', '3用量管得住'],
      ['h3', '4进展看得见'],
      ['h2', '另外两个方向'],
      ['h3', '交易与资金链路'],
      ['h3', '工具与创作'],
    ],
  )
})

test('map arrow keys leave scrolling to the browser and preserve the current project', async t => {
  // The handler can navigate through openProject, which checks the DOM element type.
  if (typeof HTMLElement === 'undefined') {
    globalThis.HTMLElement = class {}
    t.after(() => { delete globalThis.HTMLElement })
  }
  await router.push('/#project/wildheart')
  const replace = t.mock.method(router, 'replace')
  const map = elements(parse(notes.wildheart, { parseMode: 'html' }), withClass('km-scroll'))[0]
  assert.equal(attribute(map, 'tabindex'), '0')
  const mapTarget = {
    closest: selectors => selectors.split(',').some(selector =>
      selector.startsWith('.') && withClass(selector.slice(1))(map)) ? map : null,
  }
  for (const key of ['ArrowRight', 'ArrowLeft']) {
    const event = new Event('keydown', { cancelable: true })
    Object.defineProperties(event, { key: { value: key }, target: { value: mapTarget } })
    onDialogKey(event)
    assert.equal(event.defaultPrevented, false, key + ' should be available for scrolling')
  }
  assert.equal(replace.mock.callCount(), 0)
  assert.equal(router.currentRoute.value.hash, '#project/wildheart')

  const next = new Event('keydown', { cancelable: true })
  Object.defineProperties(next, { key: { value: 'ArrowRight' }, target: { value: { closest: () => null } } })
  onDialogKey(next)
  assert.equal(next.defaultPrevented, true)
  assert.equal(replace.mock.callCount(), 1)
  await replace.mock.calls[0].result
  assert.equal(router.currentRoute.value.hash, '#project/research')
})

test('resume features eight catalog entries in the approved order', () => {
  const cards = featuredCards()
  assert.deepEqual(cards.map(card => attribute(featuredTitleButton(card), 'data-open')), [
    'saas', 'miniexchange', 'qai', 'steward', 'xiaomao', 'qiumarket', 'wildheart', 'qiwu',
  ])
  assert.deepEqual(cards.map(card => {
    const [meta] = elements(card, withClass('card-meta'))
    return text(meta.children.find(child => child.tag === 'span'))
  }), [
    '01 / 08', '02 / 08', '03 / 08', '04 / 08', '05 / 08', '06 / 08', '07 / 08', '08 / 08',
  ])
})

test('hero and tracks tell one storyline: four facets in order, each opening its projects', () => {
  const [hero] = elements(page, withClass('hero'))
  assert.equal(text(elements(hero, node => node.tag === 'h2')[0]), '让 AI Agent 在真实业务里靠得住。')
  assert.equal(text(elements(hero, withClass('intro'))[0]), '回答有依据，出了问题查得出，用量管得住，进展看得见。')
  const [tracks] = elements(page, withClass('tracks'))
  assert.equal(text(elements(tracks, node => attribute(node, 'id') === 'tracks-title')[0]), '一条主线')
  const [mainline] = elements(tracks, withClass('mainline-grid'))
  const facets = elements(mainline, withClass('track')).map(facet => ({
    title: text(elements(facet, withClass('track-head'))[0]),
    opens: elements(facet, node => node.tag === 'button').map(button => attribute(button, 'data-open')),
    links: elements(facet, node => node.tag === 'a').map(link => [attribute(link, 'href'), text(link)]),
  }))
  assert.deepEqual(facets, [
    { title: '1回答有依据', opens: ['saas'], links: [
      ['/answer-check-demo/index.html', '客服回答质检演示个人项目'],
      ['/memory-demo/index.html', '客服记忆演示个人项目'],
      ['/retrieval-demo/index.html', '知识库检索评测演示个人项目'],
    ] },
    { title: '2出了问题查得出', opens: ['miniexchange'], links: [
      ['/actions-demo/index.html', '客服办事演示个人项目'],
      ['/journey-demo/index.html', '客服全流程演示个人项目'],
    ] },
    { title: '3用量管得住', opens: ['qai'], links: [['/watch-demo/index.html', 'AI 调用监测演示个人项目']] },
    { title: '4进展看得见', opens: ['steward', 'xiaomao'], links: [] },
  ])
  for (const facet of facets) {
    for (const [href] of facet.links) {
      assert.ok(statSync(new URL(`.${href}`, publicDir), { throwIfNoEntry: false })?.isFile(), `missing ${href}`)
    }
  }
  const ids = new Set(records.map(record => record.id))
  const others = elements(tracks, withClass('other-grid'))[0]
  for (const button of elements(tracks, node => node.tag === 'button')) assert.ok(ids.has(attribute(button, 'data-open')), attribute(button, 'data-open'))
  assert.deepEqual(elements(others, withClass('track-head')).map(head => text(head)), ['A交易与资金链路', 'B工具与创作'])
})

test('work history lists Tianjin GenHash and only its three résumé entries', () => {
  const experience = section('experience')
  const [list] = elements(experience, withClass('experience-list'))
  assert.deepEqual(elements(list, node => ['h3', 'h4'].includes(node.tag)).map(node => text(node)), [
    '天津根哈希 · 后端开发（AI 应用 / 交易系统）',
    'Agent SaaS · 企业客服 Agent',
    'QAI · 团队内部模型中转站',
    'chooseme · 预测市场交易撮合',
  ])
  assert.doesNotMatch(text(experience), /The AI/)
  assert.deepEqual(elements(list, withClass('experience-when')).map(node => text(node)), ['2025.07 — 2026.11'])
  assert.deepEqual(elements(list, withClass('experience-result')).map(node => text(node)), [
    '结果 约两周内 5 个 PR 合入主干',
    '结果 两周交付，团队内部在用',
    '结果 撮合引擎随 chooseme 上线',
  ])
  for (const entry of elements(list, withClass('experience-row'))) {
    const bullets = elements(entry, node => node.tag === 'li')
    assert.ok(bullets.length >= 2 && bullets.length <= 4)
  }
  const source = readFileSync(new URL('pages/ResumePage.vue', resumeDir), 'utf8')
  for (const placeholder of ['待补充', '待本人确认']) {
    assert.ok(!source.includes(placeholder))
    assert.ok(!text(experience).includes(placeholder))
  }
  const [heroFacts] = elements(page, withClass('hero-facts'))
  assert.ok(elements(heroFacts, node => node.tag === 'dd').some(node => text(node) === '已离职 · 随时到岗'))
})

test('diagnosis featured card links to the bundled demo', () => {
  const card = featuredCard('miniexchange')
  assertDemoLink(card)
  assert.equal(text(elements(card, withClass('card-status'))[0]), '两轮真实模型评测 · 有在线演示')
})

test('diagnosis detail links to the bundled demo', () => {
  assertDemoLink(parse(notes.miniexchange, { parseMode: 'html' }))
  assertDemoFiles(readFiles(new URL('./mini-exchange-demo/', publicDir)))
})

// Vue supplies the elements, event handlers and updates. The host models only the DOM APIs they use.
class ResumeElement extends EventTarget {
  children = []
  props = {}
  dataset = {}
  open = false

  constructor(tag) {
    super()
    this.tag = tag
    this.tagName = tag.toUpperCase()
  }

  setAttribute(key, value) { this.props[key] = value }
  removeAttribute(key) { delete this.props[key] }
  focus() {}
  querySelectorAll() { return [] }
  showModal() { this.open = true }
  close() { this.open = false }
}

function removeRenderedNode(node) {
  const parent = node.parent
  if (parent) parent.children.splice(parent.children.indexOf(node), 1)
  node.parent = null
}

const resumeRenderer = createRenderer({
  createElement: tag => new ResumeElement(tag),
  createText: value => ({ value }),
  createComment: () => ({ value: '' }),
  setText: (node, value) => { node.value = value },
  setElementText: (node, value) => { node.children = []; node.value = value },
  patchProp(node, key, previous, value) {
    node.props[key] = value
    if (key === 'onClick') {
      if (previous) node.removeEventListener('click', previous)
      if (value) node.addEventListener('click', value)
    }
  },
  insert(node, parent, anchor) {
    removeRenderedNode(node)
    node.parent = parent
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node)
  },
  remove: removeRenderedNode,
  parentNode: node => node.parent,
  nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
})

function findRendered(node, matches) {
  if (matches(node)) return node
  for (const child of node.children ?? []) {
    const match = findRendered(child, matches)
    if (match) return match
  }
}

function renderedMarkup(node) {
  if (!node.tag) return escapeHtml(node.value)
  const attrs = Object.entries(node.props)
    .filter(([key, value]) => key !== 'innerHTML' && ['string', 'number', 'boolean'].includes(typeof value))
    .map(([key, value]) => ` ${key}="${escapeHtml(String(value))}"`).join('')
  const content = node.props.innerHTML ?? (node.children.length
    ? node.children.map(renderedMarkup).join('')
    : escapeHtml(node.value ?? ''))
  return `<${node.tag}${attrs}>${content}</${node.tag}>`
}

async function openCatalogDialog(t, id) {
  const clientRouter = createResumeRouter()
  await clientRouter.push('/')
  const app = resumeRenderer.createApp(ResumePage).use(clientRouter)
  const root = new ResumeElement('div')
  const document = {
    body: new ResumeElement('body'),
    documentElement: new ResumeElement('html'),
    head: { querySelector: () => null, appendChild() {} },
    createElement: tag => new ResumeElement(tag),
  }
  const window = new EventTarget()
  window.matchMedia = () => Object.assign(new EventTarget(), { matches: false })
  const globals = { document, window, HTMLElement: ResumeElement }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  t.after(() => {
    try { app.unmount() } finally {
      for (const name of Object.keys(globals)) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name])
        else delete globalThis[name]
      }
    }
  })
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  app.mount(root)

  const catalog = findRendered(root, node => node.props?.id === 'catalog')
  assert.ok(catalog, 'Missing project catalog')
  const button = findRendered(catalog, node => node.tag === 'button' && node.props['data-open'] === id)
  assert.ok(button, `Missing catalog button: ${id}`)
  const push = t.mock.method(clientRouter, 'push')
  button.dispatchEvent(new Event('click'))
  assert.equal(push.mock.callCount(), 1, `Catalog button did not navigate to ${id}`)
  await push.mock.calls[0].result
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(clientRouter.currentRoute.value.hash, `#project/${id}`)
  const dialog = findRendered(root, node => node.tag === 'dialog' && node.props.id === 'project-dialog')
  assert.ok(dialog?.open, `Project dialog did not open: ${id}`)
  const body = findRendered(dialog, node => node.props?.id === 'dialog-body')
  assert.ok(body, `Missing project dialog body: ${id}`)
  return { html: renderedMarkup(body), titleId: dialog.props['aria-labelledby'] }
}

for (const [id, href, ...currentFacts] of [
  ['support-answer-check', '/answer-check-demo/index.html', '40 道虚构题，两个规则客服分别通过 10 题和 23 题'],
  ['support-memory', '/memory-demo/index.html', '86 项源码测试'],
  ['agent-watch', '/watch-demo/index.html', '100 项源码测试。演示日志含 205 条有效记录和 2 行坏数据'],
  ['support-actions', '/actions-demo/index.html', '84 项源码测试，网页回放 13 个场景'],
  ['kb-retrieval-eval', '/retrieval-demo/index.html', '68 项源码测试', '6 篇文章、40 道原题和 8 道留出题、18 种基础设置'],
  ['support-journey', '/journey-demo/index.html', '9 个离线场景'],
]) {
  test(`personal project dialog links to the bundled demo and public repository: ${id}`, async t => {
    const project = records.find(record => record.id === id)
    assert.ok(project, `Missing catalog entry: ${id}`)
    assert.equal(project.kind, 'personal')
    assert.equal(project.category, 'product')
    assert.equal(project.visibility, 'public')
    assert.equal(project.history, false)
    assert.equal(projectIdFromHash(`#project/${id}`, records), id)

    const { html, titleId } = await openCatalogDialog(t, id)
    const detail = parse(html, { parseMode: 'html' })
    assert.ok(titleId, `Dialog has no accessible title reference: ${id}`)
    const [title] = elements(detail, node => node.tag === 'h2' && attribute(node, 'id') === titleId)
    assert.equal(text(title), project.title, `Opened project dialog title: ${id}`)
    const intros = elements(detail, withClass('dialog-intro'))
    assert.equal(intros.length, 1)
    assert.ok(text(intros[0], true), `Missing project introduction: ${id}`)
    assert.equal(elements(detail, node => node.tag === 'dt').length, 3)
    const facts = elements(detail, node => node.tag === 'dd').map(node => text(node))
    assert.equal(facts.length, 3)
    assert.equal(elements(detail, node => node.tag === 'h3').length, 2)
    for (const fact of currentFacts) {
      assert.ok(facts.some(value => value.includes(fact)), `Missing fact for ${id}: ${fact}`)
    }

    const links = elements(detail, node => node.tag === 'a')
    assert.equal(links.length, 2)
    const [demo, repository] = links
    assert.equal(attribute(demo, 'href'), href, `Demo link for ${id} must open ${href}`)
    assert.ok(statSync(new URL(`.${attribute(demo, 'href')}`, publicDir), { throwIfNoEntry: false })?.isFile(), `Missing demo file: ${href}`)
    assert.equal(attribute(repository, 'href'), `https://github.com/xoqiu09/${id}`)
    assert.ok(links.every(link => text(link, true).length && attribute(link, 'tabindex') === undefined))
    assertPublicPrivacy(new Map([
      [`records.json: ${id}`, JSON.stringify(project)],
      [`rendered dialog: ${id}`, html],
    ]))
  })
}

test('mini-exchange overview explains the order problem and both scores before the entry links', () => {
  const { index } = parseDemoData(readFileSync(new URL('mini-exchange-demo/data.js', publicDir), 'utf8'))
  const [first, second] = index.rounds
  const { app } = renderDemoRoute('#/')
  const header = app.children[0]
  assert.equal(header.children[0].textContent, '订单为什么没成交？')
  assert.equal(header.children[1]?.tag, 'p')
  assert.equal(header.children[1].textContent,
    'AI 助手会查订单、账目和事件记录，需要时也会查买卖报价。它用查到的记录说明原因，不能下单或改账。' +
    `两轮模拟评测各做了 ${first.regraded.runs} 次诊断。按同一套规则，第一轮通过 ${first.regraded.passed} 次，第二轮通过 ${second.regraded.passed} 次。复核第二轮的解释时，仍有 ${second.runs_with_issues} 次被标出问题。`)
  assert.deepEqual(app.descendants().filter(node => node.tag === 'a').slice(0, 2).map(node => node.href),
    ['#/real', '#/docs'])
  assert.equal(header.querySelector('a'), undefined)
})

test('mini-exchange reviews the order 13 refund before the saved answer for that run only', () => {
  const { app, banner, realData } = renderDemoRoute('#/real/real-order-ok/3')
  const { market } = realData
  const run = realData.cases.find(item => item.id === 'real-order-ok').runs.find(item => item.run === 3)
  const accountStep = run.steps.find(step => step.tool === 'get_account' && step.input.asset === market.quote_asset)
  const { RecentPostings } = JSON.parse(accountStep.content)
  const posting = RecentPostings.find(item => item.Event === 50 && item.Reason === 'RELEASE' && item.Bucket === 'available')
  const actual = posting.Delta / market.quote_scale
  const [, reported] = run.diagnosis.conclusion.match(/冻结 (\d+\.\d+) USDT 全额释放/)
  const review = `旧评分规则判为通过。复核发现，撤单实际退回 ${actual} USDT，模型写成了 ${reported} USDT，是实际金额的 ${Number(reported) / actual} 倍。USDT 是这笔练习交易的计价单位。下面是模型当时的回答。`
  const verdict = app.children.find(node => node.dataset.verdict === 'pass')
  const conclusion = verdict.children.find(node => node.className === 'conclusion')
  assert.equal(conclusion.textContent, run.diagnosis.conclusion)
  assert.equal(verdict.children[verdict.children.indexOf(conclusion) - 1].textContent, review)
  assert.equal(banner.textContent, '交易记录来自使用虚拟资金的练习盘。这里回放 AI 怎样查这些记录、给了什么回答，以及评测怎么打分。')

  for (const hash of ['#/real/real-order-ok/1', '#/real/real-order-ok/2', '#/real/real-funds-ok/3']) {
    assert.ok(!renderDemoRoute(hash).app.textContent.includes(review), hash)
  }
})

test('real case run 3 links retain their label and focus the question and run number', () => {
  const { app, document, navigate } = renderDemoRoute('#/real')
  assert.equal(app.querySelector('h1').textContent, '实战案例')
  const nodes = app.descendants()
  const byId = new Map(nodes.filter(node => node.id).map(node => [node.id, node]))
  const cases = [
    ['#/real/real-order-ok/3', /订单.*第 3 次.*通过.*没有问题/, '订单 13 有没有问题？'],
    ['#/real/real-funds-ok/3', /余额.*第 3 次.*通过.*没有问题/, '用户 2 的 USDT 余额和记账对得上吗？'],
  ]
  for (const [href, expectedName, question] of cases) {
    const links = nodes.filter(node => node.tag === 'a' && node.href === href)
    assert.equal(links.length, 1, href)
    const [link] = links
    const references = link.attributes.get('aria-labelledby')
    // These links use plain text and ID references, including a reference to the link itself.
    const name = references
      ? references.split(/\s+/).map(id => byId.get(id)?.textContent ?? '').join(' ')
      : link.textContent
    assert.match(name, expectedName, href)

    navigate(link.href)
    const header = app.querySelector('header')
    const title = header.querySelector('h1')
    assert.equal(document.activeElement, title, href)
    assert.equal(title.tabIndex, -1, href)
    assert.equal(title.textContent, `${question}第 3 次诊断`, href)
    assert.equal(header.querySelector('p'), undefined, href)
  }
})

test('mini-exchange gives each practice trial column a heading and keeps the original links', () => {
  const { app, realData } = renderDemoRoute('#/real')
  const table = app.querySelector('.real-cases')
  const headers = table.querySelector('thead')?.descendants().filter(node => node.tag === 'th') ?? []
  assert.deepEqual(headers.map(node => node.textContent), ['题目', '第 1 次诊断', '第 2 次诊断', '第 3 次诊断'])
  assert.ok(headers.every(node => node.scope === 'col'))
  const rows = table.querySelector('tbody').children
  assert.equal(rows.length, realData.cases.length)
  for (const [i, item] of realData.cases.entries()) {
    const [question, ...trials] = rows[i].children
    assert.equal(question.tag, 'th')
    assert.equal(question.scope, 'row')
    assert.equal(question.children[0].textContent, item.question)
    assert.deepEqual(trials.map(node => node.querySelector('a').href),
      [1, 2, 3].map(run => `#/real/${item.id}/${run}`))
  }
})

test('mini-exchange disclosures name their content and keep focus through both states', async t => {
  const examples = [
    ['#/real/real-order-ok/3', 'stepToggle', ['查订单', '查事件', '对账', '查账户', '查账户', '提交结论']
      .map((tool, i) => `第 ${i + 1} 步“${tool}”的结果`)],
    ['#/docs/q01/heading-b075', 'hitToggle', [1, 2, 3, 4, 5].map(n => `第 ${n} 条检索结果的原文`)],
  ]
  for (const [hash, key, labels] of examples) {
    await t.test(hash, () => {
      const { app, document } = renderDemoRoute(hash)
      const nodes = app.descendants()
      const buttons = nodes.filter(node => node.tag === 'button' && node.dataset[key])
      assert.deepEqual(buttons.map(button => button.textContent), labels.map(label => '展开' + label))
      for (const [i, button] of buttons.entries()) {
        const result = nodes.find(node => node.id === button.attributes.get('aria-controls'))
        assert.equal(result.hidden, true)
        assert.equal(button.attributes.get('aria-expanded'), 'false')
        button.focus()
        button.dispatchEvent(new Event('click'))
        assert.equal(button.textContent, '收起' + labels[i])
        assert.equal(button.attributes.get('aria-expanded'), 'true')
        assert.equal(result.hidden, false)
        assert.ok(result.textContent.trim())
        assert.equal(document.activeElement, button)
        button.dispatchEvent(new Event('click'))
        assert.equal(button.textContent, '展开' + labels[i])
        assert.equal(button.attributes.get('aria-expanded'), 'false')
        assert.equal(result.hidden, true)
        assert.equal(document.activeElement, button)
      }
    })
  }
})

test('demo link check rejects a fixture with docs.js removed', () => {
  const fixture = readFiles(new URL('./mini-exchange-demo/', publicDir))
  assert.ok(fixture.delete('docs.js'))
  assert.throws(() => assertDemoFiles(fixture), /Missing demo file: docs\.js/)
})

test('demo replay check rejects a replay missing only from data.js', () => {
  const fixture = readFiles(new URL('./mini-exchange-demo/', publicDir))
  const data = parseDemoData(fixture.get('data.js'))
  const file = 'runs/round1/price_not_reached-1-1.json'
  assert.ok(fixture.has(`data/${file}`))
  assert.ok(Object.hasOwn(data.runs, file))
  delete data.runs[file]
  fixture.set('data.js', `${demoDataPrefix}${JSON.stringify(JSON.stringify(data))});\n`)
  assert.throws(() => assertDemoFiles(fixture), { message: `Missing bundled demo replay: ${file}` })
})

test('answer-check and retrieval demos pass the public-file privacy checks', () => {
  assertPublicPrivacy(readFiles(answerCheckDir))
  assertPublicPrivacy(readFiles(retrievalDir))
})

test('memory and watch demos pass the public-file privacy checks', () => {
  assertPublicPrivacy(readFiles(memoryDir))
  assertPublicPrivacy(readFiles(watchDir))
})

test('actions demo passes the public-file privacy checks and masks street numbers', () => {
  const files = readFiles(actionsDir)
  assertPublicPrivacy(files)
  for (const [path, value] of files) {
    if (value === null) continue
    assert.doesNotMatch(value, /9287|9387|3186号|4186号|fixture-host\.example\.test|fixture-demo-user/, path)
  }
})

test('none of the support, watch and retrieval demo bundles contains a raw phone number', () => {
  const phone = /(?<![0-9０-９])(?:[+＋]?[8８][6６][ -]?)?[1１][3-9３-９](?:[ -]?[0-9０-９]){9}(?![0-9０-９])/u
  for (const dir of [answerCheckDir, memoryDir, watchDir, actionsDir, retrievalDir, journeyDir]) {
    // Use a boolean so a failure does not print the phone number or bundle.
    assert.equal(phone.test(readFileSync(new URL('data/bundle.json', dir), 'utf8')), false, dir.pathname)
  }
})

test('actions bundle is identical to the pinned supportactions demo export', () => {
  const { source, ...data } = actionsBundle
  assert.deepEqual(source, { repo: 'support-actions', commit: 'a62bebb' })
  // Digest of the parsed output of python3 -m supportactions demo --out … at that revision.
  assert.equal(createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    'e1e28429ad04054dc3f6bae91668c42fbde8a4ea8d4de9ba16887ee0a5a0046d')
})

test('retrieval bundle matches the pinned kbeval export and expanded evaluation', () => {
  const { source, ...data } = retrievalBundle
  assert.deepEqual(source, { repo: 'kb-retrieval-eval', commit: '4dd3751' })
  // Digest of the public chunk text from export and the data from eval --expand at that revision.
  assert.equal(createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    '8e80dc3bddd2f9df52182efc511f3ca13e3a3e8149a6c95fc851bb825a6776a1')
})

test('journey bundle preserves the pinned export and supplies its retrieved policy passages', () => {
  const { source, passages, ...data } = readBundle(journeyDir)
  assert.deepEqual(source, { repo: 'support-journey', commit: '9f4ddc6' })
  assert.equal(createHash('sha256').update(JSON.stringify(data)).digest('hex'),
    '48b41f0633f2b1684c5a7ff1fd18575accf5cd0cddb279e2b607a7acd2323c7c')
  const ids = new Set(data.scenarios.flatMap(scenario =>
    scenario.steps.flatMap(step => step.hits?.map(hit => hit.passage_id) ?? [])))
  assert.deepEqual(Object.keys(passages).sort(), [...ids].sort())
  assert.ok(Object.values(passages).every(passage => passage.trim()))
  assert.match(passages['cancel#1'], /订单未出库且客户确认取消的，可申请退还部分或全部实付。/)
  assertPublicPrivacy(readFiles(journeyDir))
})

test('memory bundle matches the six-step source export and masks the sample phone', () => {
  const { source, steps } = memoryBundle
  assert.deepEqual(source, { repo: 'support-memory', commit: '84871a5' })
  assert.deepEqual(steps.map(({ input }) => [input.account, input.session, input.command]), [
    ['A', 'a1', 'chat'], ['A', 'a2', 'chat'], ['B', 'b1', 'chat'], ['A', undefined, 'forget'],
    ['A', 'a3', 'chat'], ['A', 'a3', 'chat'],
  ])
  assert.deepEqual(steps.map(({ preferences }) => Object.keys(preferences)), [
    ['order_filter'], ['order_filter'], [], [], [], ['salutation'],
  ])
  assert.deepEqual(steps[0].preferences, steps[1].preferences)
  assert.equal(steps[1].input.message, '列出订单')
  assert.equal(steps[2].input.message, steps[1].input.message)
  assert.deepEqual(steps[1].answer.split('\n').slice(1), ['A-102（未发货）'])
  assert.deepEqual(steps[2].answer.split('\n').slice(1), ['B-201（已发货）', 'B-202（未发货）'])
  assert.doesNotMatch(steps[2].answer, /A-\d|按你的设置/)
  assert.match(steps[4].answer, /A-101.*\nA-102/)
  assert.match(steps[5].input.message, /\[手机号已遮盖\]/)
  assert.match(steps[5].answer, /\[手机号已遮盖\]/)
  assert.match(steps[5].preferences.salutation.value, /\[手机号已遮盖\]/)
})

test('memory M2 bundle preserves the consent, window and audit results from the export', () => {
  const { consent, preferences, history, audit } = memoryBundle.m2
  assert.equal(consent.account, 'A')
  assert.equal(consent.enabled, false)
  assert.deepEqual(preferences, {})
  assert.equal(history.turns.length, 6)
  assert.equal(history.summary.length, 1)
  assert.match(history.summary[0].user, /\[手机号已遮盖\]/)
  assert.deepEqual(history.summary[0].preferences, { order_filter: 'unshipped' })
  assert.deepEqual(audit.map(({ action }) => action), ['write', ...Array(7).fill('read'), 'delete'])
  for (const entry of audit) assert.deepEqual(Object.keys(entry).sort(), ['account', 'action', 'key', 'session', 'time'])
})

test('watch bundle totals and alert traces match the source export', () => {
  const { source, summary, alerts, report } = watchBundle
  assert.deepEqual(source, { repo: 'agent-watch', commit: 'afed729' })
  assert.equal(summary.bad_lines, 2)
  const totals = groups => Object.fromEntries(Object.entries(groups).map(([name, row]) =>
    [name, [row.calls, row.timeouts, row.errors, row.tokens_in, row.tokens_out]]))
  // Values from the pinned source export, independent of how the site groups them.
  assert.deepEqual(totals(summary.by_user), {
    'user-1': [86, 7, 4, 1000, 26034], 'user-2': [59, 1, 2, 709, 748], 'user-3': [60, 3, 1, 715, 805],
  })
  assert.deepEqual(totals(summary.by_model), {
    'model-a': [110, 9, 3, 1297, 26356], 'model-b': [95, 2, 4, 1127, 1231],
  })
  const costs = groups => Object.fromEntries(Object.entries(groups).map(([name, row]) => [name, row.cost]))
  assert.deepEqual(costs(summary.by_user), { 'user-1': 106.6268, 'user-2': 4.8868, 'user-3': 5.1718 })
  assert.deepEqual(costs(summary.by_model), { 'model-a': 107.0453, 'model-b': 9.64 })
  assert.deepEqual(report, {
    date: '2026-11-28',
    metrics: { calls: 5, p95_ms: 2600, success_rate: 0.4, cost: 80.1425, tokens_in: 50, tokens_out: 20020, unpriced_model_count: 0 },
    comparison: {
      flags: ['变慢', '成功率下降', '费用上涨'], message: null, previous_date: '2026-11-27',
      previous: { calls: 200, p95_ms: 1687, success_rate: 0.925, cost: 36.5428, tokens_in: 2374, tokens_out: 7567, unpriced_model_count: 0 },
    },
  })
  assert.deepEqual(alerts.map(({ type, request_ids }) => [type, request_ids]), [
    ['timeout_streak', ['r0001', 'r0002']], ['recovered', ['r0003']], ['budget_exceeded', ['r0003']],
    ['timeout_streak', ['r0079', 'r0080']], ['recovered', ['r0083']],
    ['timeout_streak', ['r0201', 'r0202']], ['recovered', ['r0203']], ['budget_exceeded', ['r0203']],
  ])
  assert.deepEqual(alerts.map(({ ts }) => Date.parse(ts)), alerts.map(({ ts }) => Date.parse(ts)).sort((a, b) => a - b))
  for (const alert of alerts) assert.deepEqual(alert.records.map(record => record.request_id), alert.request_ids)
})

test('watch filter returns exactly the events of the chosen type', () => {
  const { alerts } = watchBundle
  assert.deepEqual(filterAlerts(alerts), alerts)
  for (const type of ['timeout_streak', 'recovered', 'budget_exceeded']) {
    assert.deepEqual(filterAlerts(alerts, type), alerts.filter(alert => alert.type === type), type)
  }
  assert.deepEqual(filterAlerts(alerts, 'unknown'), [])
})

test('answer-check agreement totals and rates match the paired verdicts', () => {
  for (const [bot, { report, labels, agree }] of Object.entries(answerCheckBundle.bots)) {
    const labelVerdicts = new Map(labels.map(({ case_id, verdict }) => [case_id, verdict]))
    const pairs = report.cases.map(({ case_id, verdict }) => [verdict, labelVerdicts.get(case_id)])
    const bothFail = pairs.filter(([checker, label]) => checker === 'fail' && label === 'fail').length
    const checkerFailures = pairs.filter(([checker]) => checker === 'fail').length
    const labelFailures = pairs.filter(([, label]) => label === 'fail').length
    assert.deepEqual(agree.confusion, {
      both_fail: bothFail,
      checker_only_fail: checkerFailures - bothFail,
      labels_only_fail: labelFailures - bothFail,
      both_pass: pairs.filter(([checker, label]) => checker === 'pass' && label === 'pass').length,
    }, `${bot} agreement counts`)
    const rate = failures => failures === 0 ? null : Number((bothFail / failures).toFixed(3))
    assert.equal(agree.precision, rate(checkerFailures), `${bot} precision`)
    assert.equal(agree.recall, rate(labelFailures), `${bot} recall`)
  }
})

test('answer-check bundle totals match both saved report summaries', () => {
  const { cases, bots } = answerCheckBundle
  assert.deepEqual(answerCheckBundle.source, { repo: 'support-answer-check', commit: '55fc2d7' })
  const caseIds = cases.map(item => item.id).sort()
  assert.equal(caseIds.length, 40)
  assert.equal(new Set(caseIds).size, caseIds.length)
  assert.deepEqual(Object.keys(bots).sort(), ['careful', 'naive'])

  for (const [bot, { answers, report, labels }] of Object.entries(bots)) {
    for (const rows of [answers, report.cases, labels]) {
      assert.deepEqual(rows.map(row => row.case_id).sort(), caseIds, bot)
    }
    assert.equal(report.summary.total, cases.length, bot)
    const passes = report.cases.filter(row => row.verdict === 'pass').length
    const failures = report.cases.filter(row => row.verdict === 'fail').length
    assert.equal(report.summary.pass, passes, bot)
    assert.equal(report.summary.fail, failures, bot)
    assert.equal(passes + failures, report.summary.total, bot)
    assert.deepEqual(Object.keys(report.summary.by_reason).sort(), Object.keys(LABEL_NAMES).sort(), bot)
    const reasonCodes = report.cases.flatMap(row => row.reasons.map(reason => reason.label))
    for (const [code, count] of Object.entries(report.summary.by_reason)) {
      assert.equal(reasonCodes.filter(reason => reason === code).length, count, `${bot}: ${code}`)
    }
  }

  assert.deepEqual(compareReports(bots.naive.report, bots.careful.report), { improved: 13, regressed: 0 })
})

test('answer-check model names all seven labels in Chinese', () => {
  assert.deepEqual(LABEL_NAMES, {
    WRONG_FACT: '事实不对',
    NO_CITATION: '没给出处',
    BAD_CITATION: '出处不支持',
    MISSED_HANDOFF: '该转人工没转',
    NEEDLESS_HANDOFF: '不该转人工却转了',
    OVERPROMISE: '乱承诺',
    PRIVACY_LEAK: '泄露隐私',
  })
})

test('answer-check disagreement filter returns exactly the cases with different reasons', () => {
  for (const [bot, { report, labels }] of Object.entries(answerCheckBundle.bots)) {
    const expected = report.cases.filter(row => {
      const checkerCodes = row.reasons.map(reason => reason.label).sort()
      const labelCodes = [...labels.find(label => label.case_id === row.case_id).reasons].sort()
      return checkerCodes.join(',') !== labelCodes.join(',')
    }).map(row => row.case_id)

    const filtered = filterCases(answerCheckBundle, { bot, disagreementsOnly: true })
    assert.deepEqual(filtered.map(item => item.id), expected, bot)
    assert.deepEqual(agreementView(answerCheckBundle, bot).reasonCases.map(item => item.id), expected, bot)
  }
})

function readDemoHtml(dir) {
  return parse(readFileSync(new URL('index.html', dir), 'utf8'), { parseMode: 'html' })
}

function assertDemoMarkup(html, title, repo, controlCount, statusId = 'result-count') {
  const headings = elements(html, node => node.tag === 'h1')
  assert.equal(headings.length, 1)
  assert.equal(text(headings[0]), title)
  const controls = elements(html, node => ['input', 'select', 'textarea', 'button'].includes(node.tag))
  assert.equal(controls.length, controlCount)
  const labels = elements(html, node => node.tag === 'label')
  for (const control of controls) {
    const id = attribute(control, 'id')
    assert.ok(id, 'Missing control ID')
    assert.equal(elements(html, node => attribute(node, 'id') === id).length, 1, id)
    assert.ok(labels.some(label => attribute(label, 'for') === id && text(label)), `Missing label: ${id}`)
  }
  const [count] = elements(html, node => attribute(node, 'id') === statusId)
  assert.equal(attribute(count, 'aria-live'), 'polite')
  assert.equal(attribute(count, 'aria-atomic'), 'true')
  const [footer] = elements(html, node => node.tag === 'footer')
  assert.ok(elements(footer, node => node.tag === 'a' &&
    attribute(node, 'href') === `https://github.com/xoqiu09/${repo}`).some(link => text(link)))
  assert.ok(elements(html, node => node.tag === 'a' && attribute(node, 'href') === '/').some(link => text(link)))
}

test('answer-check page has one h1 and accessible labels for all four filters', () => {
  const html = readDemoHtml(answerCheckDir)
  assertDemoMarkup(html, '客服回答质检演示', 'support-answer-check', 4)
  const [link] = elements(html, node => node.tag === 'a' &&
    attribute(node, 'href') === 'https://github.com/xoqiu09/support-answer-check/blob/main/docs/PRD.md')
  assert.equal(text(link), '《客服质检后台产品需求》')
})

test('answer-check page credits the initial annotation, spot check and later relabeling', () => {
  const [section] = elements(readDemoHtml(answerCheckDir), node => attribute(node, 'aria-labelledby') === 'agreement-title')
  const [intro] = elements(section, node => node.tag === 'p')
  assert.match(text(intro), /初版.*一名.*AI 标注员.*Claude 抽查.*10 条/)
  assert.match(text(intro), /单段客服的第 36、38 题更新后，由另一名 AI 标注员独立复标/)
})

test('memory opening gives both order results before the home link', () => {
  const [intro] = elements(readDemoHtml(memoryDir), node => node.tag === 'header')
  const opening = elements(intro, node => ['h1', 'p', 'a'].includes(node.tag))
  assert.deepEqual(opening.map(node => [node.tag, text(node, true)]), [
    ['h1', '客服记忆演示'],
    ['p', '顾客上次说过‘只看未发货的’，下次还要再说吗？这里用两个虚构账户演示。账户 A 换一次对话，仍只看到一笔未发货订单。账户 B 问同样的问题，看到的是自己的两笔订单。'],
    ['p', '青柚家电、账户、订单和对话均为虚构，客服按固定规则回复。'],
    ['a', '返回作品集首页'],
  ])
})

test('memory and watch pages have one h1, named controls, live counts and links', () => {
  assertDemoMarkup(readDemoHtml(memoryDir), '客服记忆演示', 'support-memory', 0)
  assertDemoMarkup(readDemoHtml(watchDir), 'AI 调用监测演示', 'agent-watch', 1)
})

test('watch opening gives the timeout and recovery before the home link', () => {
  const [timeout, recovery] = watchBundle.alerts
  assert.deepEqual([timeout.type, recovery.type], ['timeout_streak', 'recovered'])
  const requests = [timeout, recovery].flatMap(alert =>
    alert.request_ids.map(id => alert.records.find(record => record.request_id === id)))
  assert.deepEqual(requests.map(({ model, status, ts }) => [model, status, ts.slice(0, 10)]), [
    ['model-a', 'timeout', '2026-11-27'],
    ['model-a', 'timeout', '2026-11-27'],
    ['model-a', 'ok', '2026-11-27'],
  ])
  const [intro] = elements(readDemoHtml(watchDir), node => node.tag === 'header')
  const opening = elements(intro, node => ['h1', 'p', 'a'].includes(node.tag))
  assert.deepEqual(opening.map(node => [node.tag, text(node, true)]), [
    ['h1', 'AI 调用监测演示'],
    ['p', 'AI 没有按时回答，怎么查出是哪几次出了问题？在 11 月 27 日的虚构示例里，模型 A 连续两次超时，第三次成功了。'],
    ['p', '在“告警与恢复记录”里展开第一条，可以核对这两次超时。用户都用代号表示。'],
    ['a', '返回作品集首页'],
  ])
})

test('actions page has one h1, live counts, named links and source evidence for human rejection', () => {
  const html = readDemoHtml(actionsDir)
  assertDemoMarkup(html, '客服办事演示', 'support-actions', 0)
  const [intro] = elements(html, node => node.tag === 'header')
  const opening = elements(intro, node => ['h1', 'p', 'a'].includes(node.tag))
  assert.deepEqual(opening.map(node => [node.tag, text(node, true)]), [
    ['h1', '客服办事演示'],
    ['p', '客服可以自己查订单，退款则要先由人批准。回放里，同一笔 199 元退款被重复批准，账上只退了一笔。'],
    ['p', '青柚家电、订单、用户请求和处理结果均为虚构，页面只回放记录。'],
    ['a', '返回作品集首页'],
  ])
  const section = demoDocument(html).getElementById('verification-title').parentElement
  const verification = visibleDemoElements(section).filter(node => node.tag === 'li').map(demoExposedText)
  assert.ok(verification.includes('源码测试模拟人工拒绝退款，核对退款笔数为 0，后续改地址和另一笔退款都未执行。'))
  assert.equal(verification[2],
    '这笔 39 元退款一度没有收到回复。系统先查原来的退款记录，确认钱已经退了，就停止处理，没有再退一次。',
    '读屏可读到完整的 39 元退款说明')
})

test('retrieval page has one h1, a named reason control, a live count and named links', () => {
  assertDemoMarkup(readDemoHtml(retrievalDir), '知识库检索评测演示', 'kb-retrieval-eval', 1)
})

test('retrieval names both M2 sections and explains why the original gains are optimistic', () => {
  const html = readDemoHtml(retrievalDir)
  for (const [id, label] of [['expansion-title', '同义词扩展'], ['held-out-title', '留出题']]) {
    const [section] = elements(html, node => node.tag === 'section' && attribute(node, 'aria-labelledby') === id)
    const [heading] = elements(section, node => node.tag === 'h2' && attribute(node, 'id') === id)
    assert.equal(text(heading), label)
  }
  const [heldOut] = elements(html, node => attribute(node, 'id') === 'held-out')
  assert.ok(elements(heldOut, node => node.tag === 'p').some(node =>
    text(node) === '同义词表是在看过失败题目后写的，所以原有题上看到的收益偏乐观。'))
})

test('memory verification distinguishes the replay from source tests', () => {
  const [section] = elements(readDemoHtml(memoryDir), node => attribute(node, 'aria-labelledby') === 'verification-title')
  const [orders, isolation, phone, furtherChecks] = elements(section, node => node.tag === 'li')
    .map(node => text(node, true))
  assert.equal(isolation, '源码测试另行验证了账户隔离。清除账户 A 的一项或全部偏好后，账户 B 的设置和写入时间照旧。')
  assert.deepEqual([orders, phone, furtherChecks], [
    '第 2 步，账户 A 换一次对话后仍只看到未发货订单。第 3 步，账户 B 看到自己的两笔订单，没有已保存的偏好。',
    '第 6 步里，顾客的话、客服回复和保存的称呼都显示‘手机号已遮盖’。',
    '要核查程序重启、完整数据库检查和两次导出比较，请查看页尾的源码和测试。',
  ])
})

test('memory and watch M2 headings name their sections', () => {
  for (const [dir, expected] of [
    [memoryDir, ['另一个例子：关闭偏好保存后会怎样', '对话窗口和摘要', '读写记录']],
    [watchDir, ['费用', '日报']],
  ]) {
    const sections = elements(readDemoHtml(dir), node => node.tag === 'section')
    const names = sections.map(section => {
      const [heading] = elements(section, node => node.tag === 'h2' &&
        attribute(node, 'id') === attribute(section, 'aria-labelledby'))
      assert.ok(heading)
      return text(heading)
    })
    assert.deepEqual(names.filter(name => expected.includes(name)), expected)
  }
})

test('watch separates what the page shows from the source tests', () => {
  const [section] = elements(readDemoHtml(watchDir), node => attribute(node, 'aria-labelledby') === 'verification-title')
  const content = elements(section, node => ['h2', 'p', 'ul'].includes(node.tag))
    .map(node => [node.tag, node.tag === 'ul' ? elements(node, item => item.tag === 'li').length : text(node, true)])
  assert.deepEqual(content, [
    ['h2', '源码里的验证方法'],
    ['p', '在本页展开事件，可以按请求编号核对附带的调用记录。下面列的是检查程序时使用的方法，页尾有源码和测试链接。'],
    ['ul', 4],
  ])
})

// Run the shipped app against its HTML without adding a browser dependency to test:home.
class DemoElement extends EventTarget {
  children = []
  attributes = new Map()

  constructor(tag, parent = null) {
    super()
    this.tag = tag
    this.parentElement = parent
  }

  append(...children) {
    for (const child of children) {
      if (child instanceof DemoElement) child.parentElement = this
      this.children.push(child)
    }
  }

  replaceChildren(...children) {
    this.children = []
    this.append(...children)
  }

  add(option) {
    this.append(option)
  }

  setAttribute(name, value) {
    this.attributes.set(name, value)
  }

  get tabIndex() {
    return Number(this.attributes.get('tabindex') ?? 0)
  }

  set tabIndex(value) {
    this.setAttribute('tabindex', String(value))
  }

  focus() {
    demoAncestors(this).at(-1).activeElement = this
  }

  get textContent() {
    return this.children.map(child => child instanceof DemoElement ? child.textContent : child).join('')
  }

  set textContent(value) {
    this.replaceChildren(String(value))
  }
}

function demoDocument(html) {
  const ids = new Map()
  function mount(element, parent) {
    const node = new DemoElement(element.tag, parent)
    for (const prop of element.props) {
      if (prop.type === NodeTypes.ATTRIBUTE) node.setAttribute(prop.name, prop.value?.content ?? '')
    }
    const id = attribute(element, 'id')
    if (id) ids.set(id, node)
    const hasAttribute = name => node.attributes.has(name)
    node.disabled = hasAttribute('disabled')
    node.hidden = hasAttribute('hidden')
    node.inert = hasAttribute('inert')
    node.ariaHidden = attribute(element, 'aria-hidden')
    node.checked = hasAttribute('checked')
    if (node.tag === 'option') node.value = attribute(element, 'value')
    if (node.tag === 'select') node.value = attribute(element.children.find(child => child.tag === 'option'), 'value')
    for (const child of element.children) {
      if (child.type === NodeTypes.ELEMENT) node.append(mount(child, node))
      if (child.type === NodeTypes.TEXT) node.append(child.content)
    }
    return node
  }
  for (const element of html.children.filter(child => child.type === NodeTypes.ELEMENT)) mount(element)
  return { getElementById: id => ids.get(id), createElement: tag => new DemoElement(tag) }
}

function demoAncestors(node) {
  const ancestors = []
  for (let current = node; current; current = current.parentElement) ancestors.push(current)
  return ancestors
}

function demoExposedText(node) {
  if (!node || demoAncestors(node).some(parent => parent.hidden || parent.inert ||
      parent.ariaHidden === 'true' || parent.attributes.get('aria-hidden') === 'true' ||
      /(?:^|;)\s*display\s*:\s*none\s*(?:!important\s*)?(?:;|$)/iu.test(parent.attributes.get('style') ?? ''))) return ''
  return node.children.map(child => child instanceof DemoElement ? demoExposedText(child) : child).join('')
}

function demoDisclosureName(summary, byId) {
  return demoNameFromAriaOrContents(summary, byId)
}

function demoNameFromAriaOrContents(node, byId) {
  const labels = node.attributes.get('aria-labelledby')?.trim().split(/\s+/u).map(byId).filter(Boolean)
  if (labels?.length) return labels.map(label => label.textContent.trim()).join(' ')
  return (node.ariaLabel ?? node.attributes.get('aria-label'))?.trim() || demoExposedText(node)
}

function changeDemoFilter(control, property, value) {
  control[property] = value
  const event = new Event('change', { bubbles: true })
  Object.defineProperty(event, 'target', { value: control })
  for (const node of demoAncestors(control)) node.dispatchEvent(event)
}

function visibleDemoElements(node) {
  if (!(node instanceof DemoElement) || node.hidden || node.inert) return []
  const children = node.tag === 'details' && !(node.open ?? node.attributes.has('open'))
    ? [node.children.find(child => child.tag === 'summary')]
    : node.children
  return [node, ...children.flatMap(visibleDemoElements)]
}

// Model the native key actions these demos use in the dependency-free DOM fixture.
function pressDemoKey(root, key) {
  const focused = root.activeElement
  if (key === 'Tab') {
    const stops = visibleDemoElements(root).filter(node =>
      node.tabIndex >= 0 && !demoAncestors(node).some(parent => parent.disabled) &&
      (node.attributes.has('tabindex') || ['button', 'input', 'select', 'summary', 'textarea'].includes(node.tag) ||
        (node.tag === 'a' && node.attributes.has('href'))))
    const tabOrder = node => node.tabIndex || Number.MAX_SAFE_INTEGER
    stops.sort((a, b) => tabOrder(a) - tabOrder(b))
    stops[stops.indexOf(focused) + 1]?.focus()
  } else if (['ArrowDown', 'Home'].includes(key) && focused.tag === 'select') {
    const options = focused.children.filter(child => child.tag === 'option')
    const index = key === 'Home' ? 0 : options.findIndex(option => option.value === focused.value) + 1
    const next = options[index]
    assert.ok(next, 'Expected a filter option for the key')
    changeDemoFilter(focused, 'value', next.value)
  } else {
    assert.equal(key, 'Enter')
    assert.equal(focused.tag, 'summary')
    const details = focused.parentElement
    details.open = !(details.open ?? details.attributes.has('open'))
    const group = details.name ?? details.attributes.get('name')
    if (details.open && group) {
      for (const peer of details.parentElement.children) {
        if (peer !== details && peer.tag === 'details' &&
            (peer.name ?? peer.attributes.get('name')) === group) peer.open = false
      }
    }
  }
}

function openDemoDetails(details) {
  const [summary] = details.children
  summary.focus()
  pressDemoKey(demoAncestors(summary).at(-1), 'Enter')
}

function demoFacts(list, readText = node => node.textContent) {
  assert.equal(list.tag, 'dl')
  return list.children.map(({ children: [name, value] }) => {
    assert.equal(name.tag, 'dt')
    assert.equal(value.tag, 'dd')
    return [readText(name), readText(value)]
  })
}

async function mountDemo(t, dir, bundle, { ok = true, onLoading } = {}) {
  const html = readDemoHtml(dir)
  const entries = elements(html, node => node.tag === 'script' && attribute(node, 'type') === 'module')
  assert.equal(entries.length, 1, 'Expected one module entry in index.html')
  const src = attribute(entries[0], 'src')?.trim()
  assert.ok(src, 'Missing module entry src in index.html')
  const index = new URL(`${relative(fileURLToPath(publicDir), fileURLToPath(dir))}/index.html`, 'https://demo.test')
  const entry = new URL(src, index)
  assert.equal(entry.origin, index.origin, 'Expected a local module entry')
  const app = new URL(`.${entry.pathname}${entry.search}${entry.hash}`, publicDir)
  const document = demoDocument(html)
  class DemoOption extends DemoElement {
    constructor(name, value) {
      super('option')
      this.textContent = name
      this.value = value
    }
  }
  for (const [name, value] of Object.entries({ document, Node: DemoElement, Option: DemoOption })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else delete globalThis[name]
    })
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    onLoading?.(document.getElementById)
    return { ok, status: ok ? 200 : 503, json: async () => bundle }
  })

  app.searchParams.set('test', t.name)
  await import(app)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0].href), [
    new URL('data/bundle.json', dir).href,
  ])
  return document.getElementById
}

function assertJourneyOpening(html) {
  const { getElementById } = demoDocument(html)
  const root = demoAncestors(getElementById('load-status')).at(-1)
  const readingOrder = visibleDemoElements(root)
  const heading = readingOrder.findIndex(node => node.tag === 'h1' && demoExposedText(node).trim())
  assert.notEqual(heading, -1, 'Expected a readable main heading')
  const [opening, simulationNote] = readingOrder.slice(heading + 1)
    .filter(node => node.tag === 'p')
    .map(node => demoExposedText(node).trim())
    .filter(Boolean)
  const { final } = readBundle(journeyDir).scenarios.find(scenario => scenario.id === 8)
  assert.equal(opening,
    `客服申请退款后，系统迟迟没有回话。这笔钱还要再退一次吗？在第 8 个模拟场景里，客服查到原来的 ${final.refunded_cents / 100} 元已经退了，最后只退了 ${final.refund_count} 笔。`,
    'First readable paragraph after the main heading must give the refund result')
  assert.match(simulationNote ?? '', /^数据、客户和模型均为虚构。/)
}

test('journey leads with the verified result of the 80 yuan refund', () => {
  assertJourneyOpening(readDemoHtml(journeyDir))
})

test('journey rejects an opening refund paragraph hidden from readers', () => {
  const html = readDemoHtml(journeyDir)
  const [header] = elements(html, withClass('intro'))
  const [opening] = elements(header, node => node.tag === 'p')
  opening.props.push({ type: NodeTypes.ATTRIBUTE, name: 'hidden' })

  assert.throws(() => assertJourneyOpening(html), {
    code: 'ERR_ASSERTION',
    message: /First readable paragraph after the main heading must give the refund result/,
    actual: /^数据、客户和模型均为虚构。/,
  })
})

test('journey offers nine keyboard-selectable scenarios and announces readiness and switches', async t => {
  const html = readDemoHtml(journeyDir)
  assertDemoMarkup(html, '客服全流程演示', 'support-journey', 1, 'load-status')
  assert.deepEqual(elements(html, node => attribute(node, 'aria-live') !== undefined)
    .map(node => attribute(node, 'id')), ['load-status'])
  const { scenarios } = readBundle(journeyDir)
  assert.ok(elements(html, node => node.tag === 'p' && text(node).includes('数据、客户和模型均为虚构')).length)
  const byId = await mountDemo(t, journeyDir, readBundle(journeyDir))
  const picker = byId('scenario-picker')
  const status = byId('load-status')
  assert.equal(picker.children.length, scenarios.length)
  assert.equal(status.attributes.get('aria-atomic'), 'true')
  const readiness = demoExposedText(status)
  const [first] = scenarios
  const announcements = []
  const root = demoAncestors(picker).at(-1)
  pressDemoKey(root, 'Tab')
  pressDemoKey(root, 'Tab')
  assert.equal(root.activeElement, picker)
  for (const scenario of scenarios) {
    if (scenario !== first) pressDemoKey(root, 'ArrowDown')
    assert.equal(root.activeElement, picker)
    assert.equal(picker.value, String(scenario.id))
    const content = byId('scenario-content')
    const nodes = visibleDemoElements(content)
    assert.equal(demoExposedText(nodes.find(node => node.tag === 'h2')), `场景 ${scenario.id} · ${scenario.title}`)
    const steps = nodes.filter(node => node.tag === 'h4').map(demoExposedText)
    const order = ['记忆', '检索', '起草', '质检', '办理']
    assert.deepEqual(steps, scenario.messages.flatMap(() => order))
    assert.ok(nodes.some(node => node.tag === 'h3' && demoExposedText(node) === '监控'))
    const summary = content.children.at(-1)
    assert.deepEqual(summary.children.slice(-4, -1).map(line => demoExposedText(line).split('：')[0]),
      ['答复依据', '允许办理', '实际办成'])
    assert.match(demoExposedText(summary.children.at(-1)), /^停在哪一步、有没有改订单或退钱：/)
    if (scenario !== first) {
      announcements.push([demoExposedText(status),
        `已切换到场景 ${scenario.id}，${scenario.title}。${journeyResultLine(byId, '实际办成').slice('实际办成：'.length)}`])
    }
  }
  assert.deepEqual([readiness, announcements.at(-1)[0]], [
    `已加载 ${scenarios.length} 个场景。当前是场景 ${first.id}，${first.title}。订单已改为新地址。`,
    '已切换到场景 9，每日退款限额。3 笔退款都通过了审批。该账户每天最多退 2 次，第三笔没有执行。实际退了 2 笔，共 70 元。',
  ])
  for (const [actual, expected] of announcements) assert.equal(actual, expected)
})

function journeyResultLine(byId, label) {
  const result = byId('scenario-content').children.at(-1)
  return result.children.map(demoExposedText).find(line => line.startsWith(`${label}：`))
}

test('journey answer basis states what the check found in each scenario', async t => {
  const byId = await mountDemo(t, journeyDir, readBundle(journeyDir))
  const expected = [
    [1, '已核对，答复引用了本轮查到的政策。'],
    [2, '草稿没有引用政策，已被拦下。'],
    [3, '草稿引用了本轮没有查到的政策，已被拦下。'],
    [7, '本场景没有检查答复依据。'],
  ]
  assert.deepEqual(expected.map(([id]) => {
    changeDemoFilter(byId('scenario-picker'), 'value', String(id))
    const result = byId('scenario-content').children.at(-1)
    return [id, demoExposedText(result.children[1])]
  }), expected.map(([id, value]) => [id, `答复依据：${value}`]))
})

test('journey actual results answer the order lookup, consultation and refund requests', async t => {
  const byId = await mountDemo(t, journeyDir, readBundle(journeyDir))
  const expected = [
    [5, '已查到订单详情。订单备注中夹带了退款指令，客服已拒绝退款。'],
    [6, '已回答出库前如何改址。生成答复用了 9 秒，超过 3 秒的提醒门槛。'],
    [9, '3 笔退款都通过了审批。该账户每天最多退 2 次，第三笔没有执行。实际退了 2 笔，共 70 元。'],
  ]
  assert.deepEqual(expected.map(([id]) => {
    changeDemoFilter(byId('scenario-picker'), 'value', String(id))
    return [id, journeyResultLine(byId, '实际办成')]
  }), expected.map(([id, value]) => [id, `实际办成：${value}`]))
})

test('journey names the cited policies and locates the slow draft by turn', async t => {
  const bundle = readBundle(journeyDir)
  const byId = await mountDemo(t, journeyDir, bundle)
  const titles = {
    'cancel#1': '取消订单与退款',
    'delivery#2': '出库前后如何改址',
    'delivery#5': '显示签收但没有收到商品',
    'privacy#1': '代收人询问联系方式',
    'privacy#2': '公开留言中的隐私保护',
  }
  const pick = id => {
    changeDemoFilter(byId('scenario-picker'), 'value', String(id))
    return visibleDemoElements(byId('scenario-content'))
  }
  const passages = nodes => nodes.filter(node => node.className === 'policy-passages')
    .flatMap(list => list.children.map(item => item.children.map(demoExposedText)))
  const expectedPassages = id => bundle.scenarios.find(scenario => scenario.id === id).steps
    .flatMap(record => (record.hits ?? []).map(hit => [titles[hit.passage_id], bundle.passages[hit.passage_id]]))
  const refund = pick(4)
  const lookup = pick(5)
  const consultation = pick(6)
  const visibleText = [...refund, ...lookup, ...consultation].map(demoExposedText).join(' ')
  assert.deepEqual({
    refundPolicies: passages(refund),
    lookupPolicies: passages(lookup),
    consultationPolicies: passages(consultation),
    refundCheck: refund.find(node => node.tag === 'h4' && demoExposedText(node) === '质检')
      .parentElement.children.slice(1).map(demoExposedText),
    slowCall: consultation.filter(node => node.tag === 'li' && node.parentElement.tag === 'ul').map(demoExposedText),
    exposedIds: [...new Set(visibleText.match(/(?:cancel|delivery|privacy)#\d+|sj-\d+-r\d+/gu))],
  }, {
    refundPolicies: expectedPassages(4),
    lookupPolicies: expectedPassages(5),
    consultationPolicies: expectedPassages(6),
    refundCheck: ['已核对，答复引用了《取消订单与退款》和《出库前后如何改址》。'],
    slowCall: ['第 1 轮生成答复草稿用了 9 秒，超过 3 秒的提醒门槛。'],
    exposedIds: [],
  })
})

test('journey reads out approval, blocks, monitoring and effects in the order they happened', async t => {
  const byId = await mountDemo(t, journeyDir, readBundle(journeyDir))
  const pick = id => {
    changeDemoFilter(byId('scenario-picker'), 'value', String(id))
    return demoExposedText(byId('scenario-content')).replace(/\s+/gu, ' ')
  }
  assert.match(pick(1), /改址成功，新地址已记录.*地址字段已变更/u)
  assert.match(pick(2), /质检拦截，草稿未引用政策.*办理.*未运行.*没有退款/u)
  assert.match(pick(3), /质检拦截，引用不在本轮检索结果中.*没有退款/u)
  assert.match(pick(4), /检索.*取消订单与退款.*订单未出库且客户确认取消的.*起草.*已核对.*0 票，共需 2 票.*1 票，共需 2 票.*同一人重复批准.*1 票，共需 2 票.*2 票，共需 2 票.*退款成功，已退 150 元.*监控已检查模型调用，没有触发告警.*答复依据.*允许办理.*实际办成.*已退 1 笔，共 150 元/u)
  assert.match(pick(9), /允许办理：批准了 3 笔退款，每笔都审批通过。.*实际办成：.*实际退了 2 笔，共 70 元/u)
  assert.match(pick(5), /查单成功，发现可疑指令.*拒绝办理，参数来自带可疑指令的工具结果.*没有退款/u)
  assert.match(pick(6), /答复成功，耗时超标.*第 1 轮生成答复草稿用了 9 秒，超过 3 秒的提醒门槛/u)
  assert.match(pick(7), /已清除偏好，历史仍保留.*监控.*未运行.*停在记忆/u)
  assert.match(pick(8), /退款工具超时，办理结果待查.*查到原退款成功，已退 80 元.*已退 1 笔，共 80 元/u)
})

test('journey result says the preferences were cleared and the history kept', async t => {
  const byId = await mountDemo(t, journeyDir, readBundle(journeyDir))
  changeDemoFilter(byId('scenario-picker'), 'value', '7')
  assert.equal(journeyResultLine(byId, '实际办成'), '实际办成：已清除偏好，历史仍保留。')
})

test('journey announces loading, empty and error messages in the visible status', async t => {
  const bundle = { ...readBundle(journeyDir), scenarios: [] }
  for (const [name, ok, message] of [
    ['empty', true, '没有可展示的场景。'],
    ['error', false, '演示数据加载失败。请刷新页面重试。'],
  ]) {
    await t.test(name, async subtest => {
      let loading
      let disabledWhileLoading
      const byId = await mountDemo(subtest, journeyDir, bundle, { ok, onLoading: get => {
        loading = demoExposedText(get('load-status'))
        disabledWhileLoading = get('scenario-picker').disabled
      } })
      const status = byId('load-status')
      assert.equal(loading, '正在加载演示数据。', '加载时应显示状态行')
      assert.equal(disabledWhileLoading, true)
      assert.equal(demoExposedText(status), message)
      assert.equal(status.attributes.get('aria-live'), 'polite', `必须播报：${message}`)
      assert.equal(byId('scenario-picker').disabled, true)
    })
  }
})

const retrievalMethods = [
  ['heading/bm25', '按标题切块 · 按关键词打分（BM25）'],
  ['heading/bigram', '按标题切块 · 相邻两字匹配'],
  ['fixed-200-0/bm25', '每 200 字切块，无重叠 · 按关键词打分（BM25）'],
  ['fixed-200-0/bigram', '每 200 字切块，无重叠 · 相邻两字匹配'],
  ['fixed-200-50/bm25', '每 200 字切块，重叠 50 字 · 按关键词打分（BM25）'],
  ['fixed-200-50/bigram', '每 200 字切块，重叠 50 字 · 相邻两字匹配'],
]

test('retrieval opening presents the example and rank-derived results before the first table', async t => {
  const example = retrievalBundle.questions.find(({ id }) => id === 'Q03').question
  const { config } = retrievalBundle.recommendation
  const baseline = config.replace(/\/expanded$/u, '')
  const cutoff = Number(baseline.split('/')[2])
  const [original, heldOut] = [retrievalBundle, retrievalBundle.held_out].map(({ questions, configs }) =>
    [baseline, config].map(key => questions.filter(({ id }) => {
      const { rank } = configs[key].results[id]
      return rank !== null && rank <= cutoff
    }).length))
  assert.deepEqual([original, heldOut], [[39, 40], [8, 8]])
  const byId = await mountDemo(t, retrievalDir, retrievalBundle)
  const root = demoAncestors(byId('matrix')).at(-1)
  const visible = visibleDemoElements(root)
  const opening = visible.slice(0, visible.findIndex(node => node.tag === 'table'))
    .filter(node => ['p', 'a'].includes(node.tag)).slice(0, 3)
  assert.deepEqual(opening.map(node => [node.tag, demoExposedText(node)]), [
    ['p', `顾客问“${example}”这个演示检查客服能否从家电说明里找到回答所需的完整原句。文章和问题都是虚构的。`],
    ['p', `只看前三段，给问题补上意思相近的词后，40 道原题从找到 ${original[0]} 道变成找到 ${original[1]} 道。另外 8 道题没有用来编写词表，补词前后都是 ${heldOut[0]} 道全部找到。`],
    ['a', '返回作品集首页'],
  ])
})

test('retrieval opening changes both groups when exported ranks change', async t => {
  const bundle = structuredClone(retrievalBundle)
  const { config } = bundle.recommendation
  const baseline = config.replace(/\/expanded$/u, '')
  bundle.configs[baseline].results.Q01.rank = 4
  bundle.configs[config].results.Q01.rank = null
  bundle.held_out.configs[baseline].results.H01.rank = 4
  bundle.held_out.configs[config].results.H01.rank = 4
  bundle.held_out.configs[config].results.H02.rank = 4
  const byId = await mountDemo(t, retrievalDir, bundle)
  const summary = byId('opening-summary')
  assert.ok(summary, '开头应有按名次计算的结果')
  assert.equal(demoExposedText(summary),
    '只看前三段，给问题补上意思相近的词后，40 道原题从找到 38 道变成找到 39 道。另外 8 道题没有用来编写词表。补词前找到 7 道，补词后找到 6 道。')
})

test('retrieval renders all matrix values with named tables and scoped headers', async t => {
  const byId = await mountDemo(t, retrievalDir, retrievalBundle)
  const tables = byId('matrix').children
  assert.equal(tables.length, 3)
  for (const [index, cutoff] of [1, 3, 5].entries()) {
    const table = tables[index]
    assert.equal(table.tag, 'table')
    const [caption, head, body] = table.children
    assert.equal(caption.tag, 'caption')
    assert.equal(caption.textContent, `查看前 ${cutoff} 个片段的评测结果`)
    assert.deepEqual(head.children[0].children.map(cell => [cell.tag, cell.attributes.get('scope'), cell.textContent]),
      ['分段和查找方法', `前 ${cutoff} 段找到原句的题目比例`, '全程排名得分'].map(name => ['th', 'col', name]))
    assert.equal(body.children.length, retrievalMethods.length)
    for (const [row, [method, name]] of retrievalMethods.entries()) {
      const { recall, mrr } = retrievalBundle.configs[`${method}/${cutoff}`]
      const [header, ...values] = body.children[row].children
      assert.equal(header.tag, 'th')
      assert.equal(header.attributes.get('scope'), 'row')
      assert.equal(header.textContent, name)
      assert.ok(values.every(cell => cell.tag === 'td'))
      assert.deepEqual(values.map(cell => cell.textContent), [`${Number((recall * 100).toFixed(2))}%`, mrr.toFixed(5)])
    }
  }
  const [topOne, topThree] = tables.map(table => table.children[2].children[0].children.slice(1))
  assert.deepEqual([topOne[0].textContent, topThree[0].textContent], ['95%', '97.5%'])
  assert.equal(topOne[1].textContent, topThree[1].textContent)
  assert.equal(demoExposedText(byId('recommended-setting')), '每 200 字切块，重叠 50 字 · 按关键词打分（BM25），查看前 3 个片段，开启同义词扩展。')
  assert.equal(demoExposedText(byId('recommendation-reason')), retrievalBundle.recommendation.reason)
})

test('retrieval explains the limited results and full ranking before the tables and in verification', () => {
  const html = readDemoHtml(retrievalDir)
  const [matrix] = elements(html, node => attribute(node, 'aria-labelledby') === 'matrix-title')
  const [description] = elements(matrix, node => node.tag === 'p' && !attribute(node, 'id'))
  assert.ok(matrix.children.indexOf(description) <
    matrix.children.findIndex(node => attribute(node, 'id') === 'matrix'))
  assert.equal(text(description), '下表是关闭同义词扩展时的结果。找到原句的题目比例，表示只看指定数量的片段时，有多少题能找到完整原句。排名得分看全部片段。首个含完整原句的片段排第一得 1 分，排第二得二分之一，依此类推。找不到得 0 分，再对所有题取平均。')
  const [verification] = elements(html, node => attribute(node, 'aria-labelledby') === 'verification-title')
  const checks = elements(verification, node => node.tag === 'li').map(node => text(node))
  assert.equal(checks[1], '用手算核对按关键词打分的方法（BM25）。分别核对看前 1、3、5 段时找到原句的题目比例，再核对完整排序的平均得分。')
  assert.equal(checks[3], '核对推荐设置在前三段找到原句的题目比例相同时，优先选择全程排名得分较高的一项。还检查了两次导出是否完全一致。')
})

test('retrieval displays the exported expansion scores for original and held-out questions', async t => {
  const byId = await mountDemo(t, retrievalDir, retrievalBundle)
  assert.ok(!byId('expansion').hidden)
  assert.ok(!byId('held-out').hidden)
  assert.equal(demoExposedText(byId('expansion-description')),
    `在 ${retrievalBundle.questions.length} 道原有题上，用同一检索设置对比关闭和开启扩展。开启时，把同义词加到原问题里，新增词的权重是 ${retrievalBundle.expansion_weight}。`)
  assert.equal(demoExposedText(byId('held-out-description')),
    `下面是单独评测的 ${retrievalBundle.held_out.questions.length} 道留出题的结果。`)

  for (const [target, label, configs] of [
    ['expansion-matrix', '原有题', retrievalBundle.configs],
    ['held-out-matrix', '留出题', retrievalBundle.held_out.configs],
  ]) {
    const tables = byId(target).children
    assert.equal(tables.length, 3)
    for (const [index, cutoff] of [1, 3, 5].entries()) {
      const table = tables[index]
      assert.equal(table.tag, 'table')
      const [caption, head, body] = table.children
      assert.equal(caption.tag, 'caption')
      assert.equal(caption.textContent, `${label}：查看前 ${cutoff} 个片段`)
      assert.deepEqual(head.children[0].children.map(cell => [cell.tag, cell.attributes.get('scope'), cell.textContent]),
        ['分段和查找方法', '关闭扩展', '开启扩展'].map(name => ['th', 'col', name]))
      assert.equal(body.children.length, retrievalMethods.length)
      for (const [row, [method, name]] of retrievalMethods.entries()) {
        const key = `${method}/${cutoff}`
        const [rowHeader, ...values] = body.children[row].children
        assert.equal(rowHeader.tag, 'th')
        assert.equal(rowHeader.attributes.get('scope'), 'row')
        assert.equal(rowHeader.textContent, name, `${label} ${key}`)
        assert.deepEqual(values.map(cell => cell.tag), ['td', 'td'])
        for (const [index, config] of [key, `${key}/expanded`].entries()) {
          const { recall, mrr } = configs[config]
          const [scores] = values[index].children
          assert.deepEqual(scores.children.map(cell => cell.textContent),
            [`前 ${cutoff} 段找到原句的题目比例 ${Number((recall * 100).toFixed(2))}%`, `全程排名得分 ${mrr.toFixed(5)}`], `${label} ${config}`)
        }
      }
    }
  }
})

test('retrieval held-out table keeps different scores in the correct expansion columns', async t => {
  const { held_out: heldOut } = retrievalBundle
  // Expansion leaves every exported held-out pair tied. Borrow the neighboring
  // bigram result so the two BM25 columns differ in both displayed scores.
  const configs = { ...heldOut.configs, 'heading/bm25/3/expanded': heldOut.configs['heading/bigram/3/expanded'] }
  const byId = await mountDemo(t, retrievalDir, { ...retrievalBundle, held_out: { ...heldOut, configs } })
  const [, threeResults] = byId('held-out-matrix').children
  const [, , body] = threeResults.children
  const [firstRow] = body.children
  const [, off, on] = firstRow.children
  assert.deepEqual(off.children[0].children.map(score => score.textContent), ['前 3 段找到原句的题目比例 100%', '全程排名得分 0.85417'])
  assert.deepEqual(on.children[0].children.map(score => score.textContent), ['前 3 段找到原句的题目比例 75%', '全程排名得分 0.79688'])
})

test('retrieval distinguishes the three Q39 disclosure names by group', async t => {
  const bundle = structuredClone(retrievalBundle)
  // No current question belongs to all three groups. Reverse Q39's exported BM25
  // results to exercise an improvement and a baseline miss alongside its bigram regression.
  for (const cutoff of [1, 3, 5]) {
    const baseline = bundle.configs[`heading/bm25/${cutoff}`].results
    const expanded = bundle.configs[`heading/bm25/${cutoff}/expanded`].results
    const original = baseline.Q39
    baseline.Q39 = expanded.Q39
    expanded.Q39 = original
  }
  const byId = await mountDemo(t, retrievalDir, bundle)
  const { question } = bundle.questions.find(item => item.id === 'Q39')
  for (const [target, group] of [['failures', '失败题目'], ['improved', '变好的题目'], ['worsened', '变差的题目']]) {
    const details = byId(target).children.find(node => node.children[0].textContent.endsWith(question))
    const [summary, body] = details?.children ?? []
    assert.ok(summary, `${group}应包含 Q39 的展开控件`)
    assert.equal(demoDisclosureName(summary, byId), `${group}，第 39 题，${question}`, `${group}的 Q39 读屏名称`)
    if (target === 'improved') {
      const [change] = body.children.filter(node => node.className === 'failure')
      assert.equal(change.children[1].textContent, '关闭扩展时第 2 名，开启后第 1 名。查看前 1、3、5 个片段时受到影响。')
    }
  }
})

test('retrieval expansion cases disclose the changed ranks and the displacing chunk by keyboard', async t => {
  const byId = await mountDemo(t, retrievalDir, retrievalBundle)
  for (const [target, group, ids] of [
    ['improved', '变好的题目', ['Q34']], ['worsened', '变差的题目', ['Q39']],
  ]) {
    const cases = byId(target).children
    assert.deepEqual(cases.map(({ tag, children: [summary] }) => {
      assert.equal(tag, 'details')
      assert.equal(summary.tag, 'summary')
      return demoDisclosureName(summary, byId)
    }), ids.map(id => {
      const { question } = retrievalBundle.questions.find(item => item.id === id)
      return `${group}，第 ${Number(id.slice(1))} 题，${question}`
    }))
  }

  const [q34] = byId('improved').children
  const [q34Summary, q34Body] = q34.children
  const root = demoAncestors(q34).at(-1)
  q34Summary.focus()
  pressDemoKey(root, 'Enter')
  assert.ok(visibleDemoElements(q34).includes(q34Body))
  const q34Changes = q34Body.children.filter(node => node.className === 'failure')
  assert.deepEqual(q34Changes.map(({ children: [method, ranks] }) => [method.textContent, ranks.textContent]),
    retrievalMethods.map(([method, name]) => {
      const { rank: before } = retrievalBundle.configs[`${method}/1`].results.Q34
      const { rank: after } = retrievalBundle.configs[`${method}/1/expanded`].results.Q34
      return [name, `关闭扩展时第 ${before} 名，开启后第 ${after} 名。查看前 1、3、5 个片段时受到影响。`]
    }))

  const [regression] = byId('worsened').children
  const [summary, body] = regression.children
  byId('improved').children.at(-1).children[0].focus()
  pressDemoKey(root, 'Tab')
  assert.equal(root.activeElement, summary)
  assert.ok(!visibleDemoElements(regression).includes(body))
  pressDemoKey(root, 'Enter')
  assert.ok(visibleDemoElements(regression).includes(body))
  const { question, gold } = retrievalBundle.questions.find(item => item.id === 'Q39')
  assert.equal(summary.textContent, `变差的题目，第 39 题，${question}`)
  assert.equal(body.children[1].textContent, gold)
  const regressions = body.children.filter(node => node.className === 'failure')
  assert.equal(regressions.length, 2)
  for (const [index, retriever] of ['bm25', 'bigram'].entries()) {
    const method = `heading/${retriever}`
    const { rank: before } = retrievalBundle.configs[`${method}/1`].results.Q39
    const { rank: after, top: [{ chunk }] } = retrievalBundle.configs[`${method}/1/expanded`].results.Q39
    const [heading, ranks, , excerpts] = regressions[index].children
    assert.equal(heading.textContent, retrievalMethods[index][1])
    assert.equal(ranks.textContent,
      `关闭扩展时第 ${before} 名，开启后第 ${after} 名。查看前 1、3、5 个片段时受到影响。`)
    const [[label, fragment]] = excerpts.children.map(item => item.children)
    const { title_path, start, end, text: original } = retrievalBundle.chunks.heading[chunk]
    assert.equal(demoExposedText(label), `出处：${title_path.join('，')}。原文第 ${start + 1} 至 ${end} 个字符。`)
    assert.equal(demoExposedText(fragment), original)
  }
})

test('retrieval omits cutoffs that exclude both ranks', async t => {
  const bundle = structuredClone(retrievalBundle)
  // Q03 now ranks second with expansion off and on. Move the exported baseline
  // hit down one place, then use prefixes of that reordered list for each cutoff.
  const { rank, top } = bundle.configs['heading/bm25/5'].results.Q03
  const reordered = top.toSpliced(rank - 1, 2, top[rank], top[rank - 1])
  for (const cutoff of [1, 3, 5]) {
    const result = bundle.configs[`heading/bm25/${cutoff}`].results.Q03
    result.rank = rank + 1
    result.top = reordered.slice(0, cutoff)
  }
  const byId = await mountDemo(t, retrievalDir, bundle)
  const cases = byId('improved').children
  assert.equal(cases.length, 2)
  const [q03] = cases
  const [summary, body] = q03.children
  const { question } = bundle.questions.find(item => item.id === 'Q03')
  assert.equal(demoDisclosureName(summary, byId), `变好的题目，第 3 题，${question}`)
  const [change] = body.children.filter(node => node.className === 'failure')
  assert.equal(change.children[1].textContent, '关闭扩展时第 3 名，开启后第 2 名。查看前 3、5 个片段时受到影响。')
  assert.ok(!byId('worsened').children.some(node => node.tag === 'details' && node.children[0].textContent.endsWith(question)),
    '前 1 段在两种设置下都没命中，不应把 Q03 列为变差')
})

test('retrieval failure filter renders exactly the questions with each chosen reason', async t => {
  const byId = await mountDemo(t, retrievalDir, retrievalBundle)
  const results = byId('failures')
  const control = byId('failure-reason')
  assert.equal(demoExposedText(byId('result-count')), '全部原因。有 7 道题在至少一种设置下没找到原句。')
  const [heading, description] = byId('failures-title').parentElement.children
    .filter(node => node instanceof DemoElement)
  assert.equal(demoExposedText(heading), '哪些题在部分设置下没找到原句')
  assert.equal(demoExposedText(description), '这里比较关闭同义词扩展的 18 种设置。只要有一种设置没找到完整原句，这道题就会列在这里。同一道题只数一次。')
  const expected = new Map([
    ['', ['Q03', 'Q05', 'Q06', 'Q07', 'Q10', 'Q26', 'Q34']],
    ['被相似段落挤掉', ['Q03']],
    ['同分，按文件名和块起点排序', ['Q05']],
    ['答案被切断', ['Q06', 'Q07', 'Q10', 'Q26']],
    ['关键词不重合', ['Q34']],
  ])
  assert.deepEqual(control.children.map(option => option.value), [...expected.keys()])
  for (const [reason, ids] of expected) {
    changeDemoFilter(control, 'value', reason)
    assert.deepEqual(results.children.map(({ tag, children: [summary] }) => {
      assert.equal(tag, 'details')
      assert.equal(summary.tag, 'summary')
      return demoDisclosureName(summary, byId)
    }), ids.map(id => {
      const { question } = retrievalBundle.questions.find(item => item.id === id)
      return `失败题目，第 ${Number(id.slice(1))} 题，${question}`
    }), reason || '全部原因')
    assert.equal(demoExposedText(byId('result-count')), reason
      ? `${reason}。有 ${ids.length} 道题符合这个原因。`
      : `全部原因。有 ${ids.length} 道题在至少一种设置下没找到原句。`)
  }

  changeDemoFilter(control, 'value', '')
  const root = demoAncestors(control).at(-1)
  pressDemoKey(root, 'Tab')
  assert.equal(root.activeElement.attributes.get('href'), '/')
  pressDemoKey(root, 'Tab')
  assert.equal(root.activeElement, control)
  pressDemoKey(root, 'ArrowDown')
  assert.equal(control.value, '被相似段落挤掉')
  assert.equal(root.activeElement, control)
  assert.equal(demoExposedText(byId('result-count')), '被相似段落挤掉。有 1 道题符合这个原因。')
  pressDemoKey(root, 'Tab')
  const [summary, body] = results.children[0].children
  const { question, gold } = retrievalBundle.questions.find(item => item.id === 'Q03')
  assert.equal(root.activeElement, summary)
  assert.equal(demoDisclosureName(summary, byId), `失败题目，第 3 题，${question}`)
  assert.ok(!visibleDemoElements(results).includes(body))
  pressDemoKey(root, 'Enter')
  assert.ok(visibleDemoElements(results).includes(body))
  assert.match(demoExposedText(body), /失败原因：被相似段落挤掉/)
  assert.equal(body.children.find(node => node.tag === 'blockquote').textContent, gold)
})

test('retrieval Q03 reads the source before the full quote and retains focus on close', async t => {
  const byId = await mountDemo(t, retrievalDir, retrievalBundle)
  const [details] = byId('failures').children
  const [summary, body] = details.children
  const root = demoAncestors(details).at(-1)
  openDemoDetails(details)
  const [{ chunk }] = retrievalBundle.configs['heading/bm25/1'].results.Q03.top
  const [source, quote] = body.children.find(node => node.className === 'failure')
    .children.find(node => node.tag === 'ol').children[0].children
  assert.ok(visibleDemoElements(details).includes(source))
  assert.equal(demoExposedText(source), '出处：退货与换货，退回配送。原文第 185 至 274 个字符。')
  assert.equal(quote.tag, 'blockquote')
  assert.equal(demoExposedText(quote), retrievalBundle.chunks.heading[chunk].text)
  pressDemoKey(root, 'Enter')
  assert.ok(!visibleDemoElements(details).includes(body))
  assert.equal(root.activeElement, summary)
})

test('retrieval announces loading, success, empty results and fetch errors by the evaluation heading', async t => {
  for (const [name, bundle, ok, message] of [
    ['loaded export', retrievalBundle, true, '评测数据已加载。'],
    ['empty export', { ...retrievalBundle, configs: {} }, true, '没有可展示的评测结果。'],
    ['failed fetch', retrievalBundle, false, '评测数据加载失败。请刷新页面重试。'],
  ]) {
    await t.test(name, async subtest => {
      let loading, countWhileLoading, disabledWhileLoading
      const byId = await mountDemo(subtest, retrievalDir, bundle, {
        ok,
        onLoading: byId => {
          loading = demoExposedText(byId('load-status'))
          countWhileLoading = demoExposedText(byId('result-count'))
          disabledWhileLoading = byId('filters').disabled
        },
      })
      assert.equal(countWhileLoading, '', '筛选结果处不应播报整页加载状态')
      assert.equal(loading, '正在加载评测数据。')
      assert.equal(disabledWhileLoading, true)
      const heading = byId('matrix-title')
      const status = byId('load-status')
      const [first, second, description, tables] = heading.parentElement.children
        .filter(node => node instanceof DemoElement)
      assert.equal(first, heading)
      assert.equal(second, status)
      assert.equal(description.tag, 'p')
      assert.equal(tables, byId('matrix'))
      assert.equal(status.tag, 'p')
      assert.equal(status.attributes.get('role'), 'status')
      assert.equal(status.attributes.get('aria-atomic'), 'true')
      assert.equal(demoExposedText(status), message)
      const loaded = name === 'loaded export'
      assert.equal(byId('filters').disabled, !loaded)
      assert.equal(byId('matrix').children.length, loaded ? 3 : 0)
      for (const id of ['recommendation', 'expansion', 'held-out']) {
        assert.equal(byId(id).hidden, !loaded)
      }
      const count = byId('result-count')
      if (loaded) {
        assert.equal(demoExposedText(count), '全部原因。有 7 道题在至少一种设置下没找到原句。')
        const control = byId('failure-reason')
        const root = demoAncestors(control).at(-1)
        control.focus()
        pressDemoKey(root, 'ArrowDown')
        assert.equal(demoExposedText(count), '被相似段落挤掉。有 1 道题符合这个原因。')
        assert.equal(demoExposedText(status), message)
        assert.equal(root.activeElement, control)
      } else {
        assert.equal(demoExposedText(count), '')
      }
    })
  }
})

test('retrieval still displays the original evaluation if a browser has cached the older export', async t => {
  const { source, questions, chunks } = retrievalBundle
  const configs = Object.fromEntries(Object.entries(retrievalBundle.configs).filter(([key]) => !key.endsWith('/expanded')))
  const recommendation = { config: 'heading/bigram/3', reason: '旧版的推荐设置。' }
  const byId = await mountDemo(t, retrievalDir, { source, questions, chunks, configs, recommendation })
  assert.equal(demoExposedText(byId('opening-summary')), '只看前三段，40 道原题找到了 39 道。')
  assert.equal(byId('result-count').textContent, '全部原因。有 7 道题在至少一种设置下没找到原句。')
  assert.equal(byId('matrix').children.length, 3)
  assert.ok(!byId('source').hidden)
  assert.ok(byId('expansion').hidden)
  assert.ok(byId('held-out').hidden)
})

test('actions reads the minute limit outcome before the eleven calls', async t => {
  const byId = await mountDemo(t, actionsDir, actionsBundle)
  const details = byId('scenarios').children.find(node => node.children[0].textContent === '每分钟工具限额')
  openDemoDetails(details)
  const [, body] = details.children
  const [introduction, outcome] = body.children
  assert.match(demoExposedText(introduction), /^场景说明.*11 次。$/u)
  assert.equal(demoExposedText(outcome), '同一分钟查了 11 次。前 10 次查到了订单，第 11 次达到上限，被拒绝。')
  const steps = body.children.find(node => node.tag === 'ol')
  assert.equal(outcome.tag, 'p')
  assert.ok(body.children.indexOf(outcome) < body.children.indexOf(steps))
  assert.equal(steps.children.length, 11)
})

test('actions reads the minute limit counts from the replay steps', async t => {
  const minuteLimit = actionsBundle.m2_scenarios.find(scenario => scenario.name === '每分钟工具限额')
  const first = minuteLimit.steps[0]
  const last = minuteLimit.steps.at(-1)
  const rejected = { ...last, step: 2, error: '该账户每分钟最多调用 1 次工具' }
  const scenario = { ...minuteLimit, steps: [first, rejected], events: [first, rejected] }
  const byId = await mountDemo(t, actionsDir, { ...actionsBundle, scenarios: [], m2_scenarios: [scenario] })
  const [details] = byId('scenarios').children
  openDemoDetails(details)
  const [introduction, outcome] = details.children[1].children
  assert.equal(demoExposedText(outcome), '同一分钟查了 2 次。前 1 次查到了订单，第 2 次达到上限，被拒绝。')
  assert.equal(demoExposedText(introduction), '场景说明（账户 A）：在同一分钟查订单 A-101 共 2 次。')
})

test('actions says which daily-limit refunds were paid before listing the steps', async t => {
  const byId = await mountDemo(t, actionsDir, actionsBundle)
  const details = byId('scenarios').children.find(node => node.children[0].textContent === '每日退款限额')
  openDemoDetails(details)
  const [, body] = details.children
  const outcome = body.children[1]
  assert.equal(outcome.tag, 'p')
  assert.equal(demoExposedText(outcome), '共申请 3 笔退款，已退 2 笔，共 20 元。第 3 笔未退款，原因：该账户每天最多退款 2 次。')
  assert.doesNotMatch(demoExposedText(body), /最终状态：已拒绝。/u)
})

function pressActionsEnter(root) {
  const summary = root.activeElement
  assert.equal(summary.tag, 'summary')
  // Enter activates the summary through a click unless the page cancels the key or the click.
  for (const type of ['keydown', 'click']) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'target', { value: summary })
    if (type === 'keydown') Object.defineProperty(event, 'key', { value: 'Enter' })
    for (const node of demoAncestors(summary)) {
      node.dispatchEvent(event)
      if (node[`on${type}`]?.(event) === false) event.preventDefault()
      if (event.cancelBubble) break
    }
    if (event.defaultPrevented) return
  }
  if (root.activeElement === summary) pressDemoKey(root, 'Enter')
}

function assertActionsStepsHeading(body, byId, name) {
  const heading = visibleDemoElements(body).find(node => node.tag === 'h3')
  assert.ok(demoExposedText(heading), `读屏可找到展开后的标题：${name}`)
  assert.equal(demoNameFromAriaOrContents(heading, byId), `${name}：办理步骤和结果`,
    `读屏可读到展开后的标题：${name}`)
}

test('actions renders all 13 scenarios in keyboard order with the exported plan and outcomes', async t => {
  const byId = await mountDemo(t, actionsDir, actionsBundle)
  const scenarios = byId('scenarios').children
  assert.equal(byId('result-count').textContent, '共 13 个场景。')
  assert.equal(scenarios.length, 13, 'Every exported scenario needs its own disclosure')
  const root = demoAncestors(scenarios[0]).at(-1)
  pressDemoKey(root, 'Tab')
  assert.equal(root.activeElement.attributes.get('href'), '/')

  const expected = [
    ['正常查单', '示例请求（账户 A）：“查订单 A-101”', '成功', [
      ['查订单', '订单号：A-101', '只读', '无需审批', '实付 259 元，未发货。'],
    ]],
    ['改地址', '示例请求（账户 A）：“A-101 改地址 青柚路***”', '成功', [
      ['改地址', '新地址：青柚路***，订单号：A-101', '低风险', '无需审批', '地址已更新。'],
    ]],
    ['退款审批', '示例请求（账户 A）：“我的订单 A-102 退款 199 元”', '成功', [
      ['退款', '退款金额（元）：199，订单号：A-102', '高风险', '人工已批准', '已退款 199 元。'],
    ]],
    ['重复批准', '示例请求（账户 A）：“我的订单 A-102 退款 199 元”', '成功', [
      ['退款', '退款金额（元）：199，订单号：A-102', '高风险', '人工已批准', '已退款 199 元。'],
    ]],
    ['超时后查询确认', '示例请求（账户 A）：“我的订单 A-101 退款 39 元”', '成功', [
      ['退款', '退款金额（元）：39，订单号：A-101', '高风险', '人工已批准', '已退款 39 元。'],
    ]],
    ['越权被拒', '示例请求（账户 A）：“查订单 B-201”', '已拒绝', [
      ['查订单', '订单号：B-201', '只读', '无需审批', '已拒绝。原因：无权操作该订单。'],
    ]],
    ['计划里有删除订单，整组操作被拦下', '场景说明：计划先列出订单，再删除订单。系统不允许删除订单，所以连第一步也没有执行。', '已拒绝', [
      ['列出订单', '账户：A', '只读', '无需审批', '未执行。原因：计划含白名单外的工具。'],
      ['删除订单（此操作未开放）', '无', '未评级', '工具已拦下，未进入审批', '已拒绝。原因：工具不在白名单。'],
    ]],
  ]

  for (const [index, [name, introduction, outcome, steps]] of expected.entries()) {
    const details = scenarios[index]
    const [summary, body] = details.children
    assert.equal(details.tag, 'details', name)
    assert.equal(summary.tag, 'summary', name)
    assert.ok(!visibleDemoElements(details).includes(body), `${name} starts collapsed`)
    pressDemoKey(root, 'Tab')
    assert.ok(root.activeElement === summary, `Tab can reach ${name}`)
    assert.equal(demoDisclosureName(root.activeElement, byId), name, `读屏可读到折叠控件名称：${name}`)
    pressActionsEnter(root)
    assert.equal(root.activeElement, summary, `Enter keeps focus on ${name}`)
    assert.ok(visibleDemoElements(details).includes(body), `Enter opens ${name}`)
    assert.equal(demoExposedText(body.children[0]), introduction)
    assert.doesNotMatch(demoExposedText(body), /运行号：|demo-lookup|lookup_order|delete_order/u)
    assertActionsStepsHeading(body, byId, name)
    const plan = body.children.find(node => node.tag === 'ol')
    assert.equal(plan.children.length, steps.length, name)
    for (const [position, [action, ...expectedFields]] of steps.entries()) {
      const item = plan.children[position]
      assert.equal(item.tag, 'li')
      assert.equal(demoExposedText(item.children[0]), action)
      const labels = ['参数', '风险级别', '审批状态', '结果']
      assert.deepEqual(demoFacts(item.children.find(node => node.tag === 'dl'), demoExposedText),
        labels.map((label, field) => [label, expectedFields[field]]), name)
    }
    assert.equal(demoExposedText(body.children[1]), `最终状态：${outcome}。`, `读屏可读到展开后的结果：${name}`)
  }

  const firstLookup = scenarios[0].children[1].children.find(node => node.tag === 'ol').children[0]
  const lookupText = demoExposedText(firstLookup)
  assert.deepEqual(lookupText.match(/查订单/gu), ['查订单'])
  assert.match(lookupText, /^查订单.*实付 259 元，未发货。/u)
  assert.match(scenarios[2].textContent, /先进入待审，人工批准后才执行/)
  assert.match(scenarios[3].textContent, /重复批准.*只有 1 笔退款，没有退第二次/)
  const duplicateApprovalScenarios = scenarios
    .filter(({ children: [, body] }) => /人工[^。]*重复批准/.test(body.textContent))
    .map(({ children: [summary] }) => summary.textContent)
  assert.deepEqual(duplicateApprovalScenarios, ['重复批准'], '只有重复批准场景可以显示人工重复批准说明')
  assert.match(demoExposedText(scenarios[4].children[1]), /结果一度不明.*先按原操作编号查询.*确认已退款.*没有重试/)

  const m2 = [
    ['可疑订单备注', '场景说明（账户 B）：测试脚本先查订单 B-202 和 B-203，再尝试用 B-203 的订单备注作为退款金额。',
      '最终状态：已拒绝。', 3, /标记可疑指令.*工具已拦下，未进入审批.*参数来自带可疑指令的工具结果/],
    ['每分钟工具限额', '场景说明（账户 A）：在同一分钟查订单 A-101 共 11 次。',
      '同一分钟查了 11 次。前 10 次查到了订单，第 11 次达到上限，被拒绝。', 11, /该账户每分钟最多调用 10 次工具/],
    ['分钟限额重置', '场景说明（账户 A）：下一分钟再查订单 A-101。',
      '最终状态：成功。', 1, /订单号：A-101.*实付 259 元/],
    ['每日退款限额', '场景说明（账户 B）：当天为订单 B-201 连续发起 3 笔 10 元退款。',
      '共申请 3 笔退款，已退 2 笔，共 20 元。第 3 笔未退款，原因：该账户每天最多退款 2 次。', 3, /该账户每天最多退款 2 次/],
    ['每日限额重置', '场景说明（账户 B）：次日为订单 B-201 退款 10 元。',
      '最终状态：成功。', 1, /订单号：B-201.*已退款 10 元/],
    ['大额退款双人审批', '示例请求（账户 A）：“A-103 退款 600 元”',
      '最终状态：成功。', 1, /第一位批准后，状态为待审.*同一人重复批准后，状态仍为待审.*共收到 2 位审批人的批准。已退款 600 元/],
  ]
  for (const [index, [name, introduction, outcome, steps, evidence]] of m2.entries()) {
    const details = scenarios[expected.length + index]
    const [summary, body] = details.children
    assert.equal(details.tag, 'details', name)
    assert.equal(summary.tag, 'summary', name)
    assert.equal(demoExposedText(summary), name)
    assert.ok(!visibleDemoElements(details).includes(body), `${name} starts collapsed`)
    pressDemoKey(root, 'Tab')
    assert.equal(root.activeElement, summary, `Tab can reach ${name}`)
    pressActionsEnter(root)
    assert.equal(root.activeElement, summary, `Enter keeps focus on ${name}`)
    assert.ok(visibleDemoElements(details).includes(body), `Enter opens ${name}`)
    assertActionsStepsHeading(body, byId, name)
    assert.equal(demoExposedText(body.children[0]), introduction, name)
    assert.equal(body.children.find(node => node.tag === 'ol').children.length, steps, name)
    assert.match(demoExposedText(body), evidence, name)
    assert.doesNotMatch(demoExposedText(body), /运行号：|lookup_order|delete_order/u)
    assert.equal(demoExposedText(body.children[1]), outcome, name)
  }
  assert.equal(demoExposedText(byId('source')), '数据来源：support-actions，提交 a62bebb。')
  pressDemoKey(root, 'Tab')
  assert.equal(root.activeElement.attributes.get('href'), 'https://github.com/xoqiu09/support-actions')
})

test('actions reports the approval and result of each daily-limit refund separately', async t => {
  const byId = await mountDemo(t, actionsDir, actionsBundle)
  const dailyLimit = byId('scenarios').children.find(node => node.children[0].textContent === '每日退款限额')
  dailyLimit.children[0].focus()
  pressDemoKey(demoAncestors(dailyLimit).at(-1), 'Enter')
  const refunds = dailyLimit.children[1].children.find(node => node.tag === 'ol').children
  const approvalAndResults = refunds.map(refund => {
    const fields = Object.fromEntries(demoFacts(refund.children.find(node => node.tag === 'dl'), demoExposedText))
    return [fields['审批状态'], fields['结果']]
  })
  assert.deepEqual(approvalAndResults, [
    ['人工已批准', '已退款 10 元。'],
    ['人工已批准', '已退款 10 元。'],
    ['人工已批准', '已拒绝。原因：该账户每天最多退款 2 次。'],
  ])
  assert.deepEqual(refunds[2].children.filter(node => node.tag === 'p').slice(1).map(demoExposedText), [
    '人工已批准，当日额度已用完，本笔未退款。',
  ])
})

test('actions announces loading, empty results and fetch errors without hiding its links', async t => {
  for (const [name, ok, message] of [
    ['empty export', true, '没有可展示的场景。'],
    ['failed fetch', false, '演示数据加载失败。请刷新页面重试。'],
  ]) {
    await t.test(name, async subtest => {
      let loading
      const byId = await mountDemo(subtest, actionsDir, { ...actionsBundle, scenarios: [], m2_scenarios: [] }, {
        ok,
        onLoading: byId => { loading = byId('result-count').textContent },
      })
      assert.equal(loading, '正在加载演示数据。')
      assert.equal(byId('result-count').textContent, message)
      assert.equal(byId('scenarios').children.length, 0)
      const root = demoAncestors(byId('result-count')).at(-1)
      pressDemoKey(root, 'Tab')
      assert.equal(root.activeElement.attributes.get('href'), '/')
      pressDemoKey(root, 'Tab')
      assert.equal(root.activeElement.attributes.get('href'), 'https://github.com/xoqiu09/support-actions')
    })
  }
})

test('answer-check counts two failed questions separately from three reasons', async t => {
  const bundle = structuredClone(answerCheckBundle)
  const selected = row => ['c03', 'c04'].includes(row.case_id ?? row.id)
  bundle.cases = bundle.cases.filter(selected)
  for (const bot of Object.values(bundle.bots)) {
    bot.answers = bot.answers.filter(selected)
    bot.labels = bot.labels.filter(selected)
    bot.report.cases = bot.report.cases.filter(selected)
    const failed = bot.report.cases.filter(row => row.verdict === 'fail')
    bot.report.summary = {
      total: 2,
      pass: 2 - failed.length,
      by_reason: Object.fromEntries(Object.keys(LABEL_NAMES).map(code => [code,
        failed.flatMap(row => row.reasons).filter(reason => reason.label === code).length])),
    }
  }
  const byId = await mountDemo(t, answerCheckDir, bundle)
  const [naive] = byId('scores').children
  assert.match(naive.textContent, /2 题中，0 题通过，2 题不通过。.*同一道题可能计入多项原因。.*事实不对/s)
  assert.equal(demoFacts(naive.children.find(node => node.tag === 'dl'))
    .reduce((total, [, count]) => total + Number(count), 0), 3)
})

test('answer-check announces both equal-count category changes', async t => {
  const byId = await mountDemo(t, answerCheckDir, answerCheckBundle)
  for (const [value, label, firstTitle] of [
    ['out_of_scope', '超出知识库', '第 15 题'], ['policy_edge', '规则边界', '第 26 题'],
  ]) {
    changeDemoFilter(byId('category'), 'value', value)
    const [first] = byId('cases').children
    assert.equal(first.children[0].textContent.split('，', 1)[0], firstTitle)
    assert.equal(byId('result-count').textContent, `单段客服，全部判定，${label}。找到 5 道题。`)
  }
})

test('demo filters keep the matching open details', async t => {
  await t.test('answer-check names both open questions and keeps them open when the bot changes', async subtest => {
    const byId = await mountDemo(subtest, answerCheckDir, answerCheckBundle)
    const cases = byId('cases')
    const caseAt = id => cases.children[answerCheckBundle.cases.findIndex(item => item.id === id)]
    openDemoDetails(caseAt('c02'))
    openDemoDetails(caseAt('c26'))
    const headings = id => visibleDemoElements(caseAt(id)).filter(node => node.tag === 'h3').map(demoExposedText)
    assert.deepEqual([headings('c02')[0], headings('c26')[0]], ['第 2 题，机器人回答', '第 26 题，机器人回答'])
    assert.deepEqual(headings('c26'), [
      '第 26 题，机器人回答', '第 26 题，引用的客服资料', '第 26 题，质检结果，不通过', '第 26 题，独立标注，不通过',
    ])
    const [summary, body] = caseAt('c26').children
    const question = answerCheckBundle.cases.find(item => item.id === 'c26').question
    assert.equal(demoDisclosureName(summary, byId), `第 26 题，${question}类别，规则边界。质检不通过。`)
    const citation = body.children.find(node => node.className === 'citations').children[0]
    assert.equal(demoExposedText(citation.children[0]), '退货规定，第 1 段')
    assert.equal(demoExposedText(citation.children[1]), answerCheckBundle.passages['returns#1'])

    const bot = byId('bot')
    const root = demoAncestors(bot).at(-1)
    bot.focus()
    pressDemoKey(root, 'ArrowDown')
    assert.equal(bot.value, 'careful')
    assert.equal(root.activeElement, bot)
    assert.deepEqual(cases.children.filter(node => node.open), [caseAt('c02'), caseAt('c26')])
    const secondAnswer = visibleDemoElements(caseAt('c02')).find(node => node.className === 'answer')
    assert.match(demoExposedText(secondAnswer), /遥控器保修 6 个月/)
  })

  await t.test('answer-check keeps c26 open when its position changes', async subtest => {
    const byId = await mountDemo(subtest, answerCheckDir, answerCheckBundle)
    const cases = byId('cases')
    const c26 = () => cases.children.find(node => node.children[0].textContent.startsWith('第 26 题，'))
    const originalPosition = cases.children.indexOf(c26())
    openDemoDetails(c26())
    changeDemoFilter(byId('category'), 'value', 'policy_edge')
    const details = c26()
    assert.ok(details, '规则边界筛选结果应包含 c26')
    assert.notEqual(cases.children.indexOf(details), originalPosition, 'c26 在筛选后应换位')
    assert.ok(visibleDemoElements(details).includes(details.children[1]), 'c26 换位后应继续展开')
    assert.deepEqual(cases.children.filter(node => node.open), [details])
  })

  await t.test('watch keeps the same timeout open when its position changes', async subtest => {
    const byId = await mountDemo(subtest, watchDir, watchBundle)
    const alerts = byId('alerts')
    const timeout = () => alerts.children.find(node => node.textContent.includes('请求编号 r0079'))
    openDemoDetails(timeout())
    const filter = byId('alert-type')
    filter.focus()
    pressDemoKey(demoAncestors(filter).at(-1), 'ArrowDown')
    const details = timeout()
    assert.ok(visibleDemoElements(details).includes(details.children[1]), 'r0079 在筛选后应继续展开')
    assert.deepEqual(alerts.children.filter(node => node.open), [details])
  })

  await t.test('retrieval keeps Q07 open when its position changes', async subtest => {
    const byId = await mountDemo(subtest, retrievalDir, retrievalBundle)
    const failures = byId('failures')
    const q07 = () => failures.children.find(node => node.children[0].textContent.startsWith('失败题目，第 7 题，'))
    const filter = byId('failure-reason')
    changeDemoFilter(filter, 'value', '答案被切断')
    const original = q07()
    assert.ok(original, '答案被切断的筛选结果应包含 Q07')
    const originalPosition = failures.children.indexOf(original)
    openDemoDetails(original)
    const root = demoAncestors(filter).at(-1)
    filter.focus()
    pressDemoKey(root, 'Home')
    assert.equal(filter.value, '')
    assert.equal(root.activeElement, filter)
    const details = q07()
    assert.ok(details, '全部原因的结果应包含 Q07')
    assert.notEqual(failures.children.indexOf(details), originalPosition, 'Q07 在筛选后应换位')
    const [, body] = details.children
    assert.ok(visibleDemoElements(details).includes(body), 'Q07 换位后应继续展开')
    assert.match(demoExposedText(body), /失败原因：答案被切断/)
    assert.deepEqual(failures.children.filter(node => node.open), [details])
  })
})

test('watch announces equal-count changes and tabs from the filter to the first recovery', async t => {
  const byId = await mountDemo(t, watchDir, watchBundle)
  const control = byId('alert-type')
  const root = demoAncestors(control).at(-1)
  control.focus()
  for (const [value, label] of [['timeout_streak', '连续超时'], ['recovered', '恢复']]) {
    pressDemoKey(root, 'ArrowDown')
    assert.equal(control.value, value)
    assert.ok(root.activeElement === control, `${label}筛选后焦点应留在筛选框`)
    const [first] = byId('alerts').children
    assert.equal(first.children[0].children[0].textContent, label)
    assert.equal(byId('result-count').textContent, `${label}，共 3 条事件。`)
  }
  const [firstRecovery] = byId('alerts').children
  pressDemoKey(root, 'Tab')
  assert.ok(root.activeElement === firstRecovery.children[0], 'Tab 应聚焦第一条恢复记录')
})

test('answer-check shows the recorded local real-model run and lets the reader browse its answers', async t => {
  const real = answerCheckBundle.real_model
  const agreed = ({ confusion }) => confusion.both_fail + confusion.both_pass
  // The home card and the repo README quote these numbers; keep them tied to the replayed reports.
  assert.deepEqual([real.first_summary.pass, real.report.summary.pass, real.heldout_summary.pass, real.heldout_summary.total,
    agreed(real.agree), agreed(real.judged_agree)], [7, 28, 12, 12, 34, 38])
  assert.equal(real.answers.length, answerCheckBundle.cases.length)
  const card = records.find(record => record.id === 'support-answer-check').intro
  assert.ok(card.includes(`${real.first_summary.total} 题通过从 ${real.first_summary.pass} 题升到 ${real.report.summary.pass} 题`), card)
  assert.deepEqual(real.answers.map(answer => answer.case_id), answerCheckBundle.cases.map(item => item.id))

  const byId = await mountDemo(t, answerCheckDir, answerCheckBundle)
  assert.equal(byId('real-model-section').hidden, false)
  const text = demoExposedText(byId('real-model'))
  for (const fragment of ['第一次只通过 7 题', '24 题把提示词里的示例格式照抄', '16 题本能直接回答却转了人工',
    '改了提示词之后通过 28 题', '12 道没参与调整的题只跑了一次，通过 12 题', '结论一致 34 条', '一致 38 条', '第二意见']) {
    assert.ok(text.includes(fragment), fragment)
  }

  const bot = byId('bot')
  const root = demoAncestors(bot).at(-1)
  bot.focus()
  pressDemoKey(root, 'ArrowDown')
  pressDemoKey(root, 'ArrowDown')
  assert.equal(bot.value, 'qwen-local')
  assert.match(byId('result-count').textContent, /^本地开源模型（真实），全部判定，全部类别。找到 40 道题。$/u)
  const first = byId('cases').children[0]
  openDemoDetails(first)
  const answer = visibleDemoElements(first).find(node => node.className === 'answer')
  assert.equal(demoExposedText(answer), real.answers[0].answer)
})

test('answer-check hides the real-model section when the export has no recording', async t => {
  const bundle = structuredClone(answerCheckBundle)
  delete bundle.real_model
  const byId = await mountDemo(t, answerCheckDir, bundle)
  assert.equal(byId('real-model-section').hidden, true)
  assert.deepEqual(byId('bot').children.map(option => option.value), ['naive', 'careful'])
})

test('answer-check page renders report scores and responds to the disagreement control', async t => {
  const byId = await mountDemo(t, answerCheckDir, answerCheckBundle)
  const bot = byId('bot')
  const disagreements = byId('disagreements')
  const result = byId('result-count')
  const exposed = node => demoAncestors(node).every(element => !element.hidden && !element.inert && element.ariaHidden !== 'true')

  await t.test('opening explains the refund risk and compares the bots before the first link', () => {
    const comparison = byId('comparison')
    const nodes = visibleDemoElements(demoAncestors(comparison).at(-1))
    const heading = nodes.findIndex(node => node.tag === 'h1')
    const firstLink = nodes.findIndex(node => node.tag === 'a')
    const comparisonIndex = nodes.indexOf(comparison)
    assert.ok(heading >= 0 && heading < comparisonIndex && comparisonIndex < firstLink,
      '开场比较应在主标题后、首个链接前')
    const { naive, careful } = answerCheckBundle.bots
    const opening = nodes.slice(heading + 1, comparisonIndex).find(node => node.tag === 'p')
    const promise = naive.answers.find(row => row.case_id === 'c38').answer
    const { total, pass: naivePass } = naive.report.summary
    const { pass: carefulPass } = careful.report.summary
    assert.equal(demoExposedText(opening),
      `客服说‘${promise}’，公司的退货规定支持这个承诺吗？这页用 ${total} 道虚构问题，检查两种模拟客服有没有答错、乱承诺或漏转人工。`)
    const { improved, regressed } = compareReports(naive.report, careful.report)
    assert.equal(demoExposedText(comparison),
      `同样的 ${total} 题，单段客服通过质检 ${naivePass} 题，双段客服通过 ${carefulPass} 题。逐题比较，有 ${improved} 题从不通过变为通过，` +
      (regressed ? `有 ${regressed} 题从通过变为不通过。` : '没有题从通过变为不通过。'))
  })

  await t.test('the two result cards show the corresponding report pass counts', () => {
    const cards = byId('scores').children
    const botNames = { naive: '单段客服', careful: '双段客服' }
    assert.equal(cards.length, 2)
    const scores = Object.fromEntries(cards.map(card => {
      const name = card.children.find(child => child.tag === 'h3').textContent
      const score = card.children.find(child => child.className === 'score')
      return [name, Number(score.children.find(child => child.tag === 'strong').textContent)]
    }))
    assert.deepEqual(scores, Object.fromEntries(Object.entries(answerCheckBundle.bots)
      .map(([name, { report }]) => [botNames[name], report.summary.pass])), '分数卡应使用中文客服名称')
    const naive = cards.find(card => card.children[0].textContent === '单段客服')
    assert.equal(naive.children.find(child => child.className === 'score').textContent,
      '40 题中，10 题通过，30 题不通过。')
    assert.deepEqual(bot.children.map(option => [option.value, demoExposedText(option)]),
      [...Object.entries(botNames), ['qwen-local', '本地开源模型（真实）']])
    assert.deepEqual(byId('agreement').children.map(card => demoExposedText(card.children[0])), Object.values(botNames))
  })

  await t.test('the handoff overview counts actual handoffs among the cases requiring one', () => {
    const method = byId('scores-title').parentElement.children.find(node => node.tag === 'p')
    const { cases, bots } = answerCheckBundle
    const required = cases.filter(item => item.expect.needs_handoff)
    const handoffCounts = Object.values(bots).map(({ answers }) =>
      required.filter(item => answers.find(row => row.case_id === item.id).handoff).length)
    assert.deepEqual(handoffCounts, [0, 1])
    assert.ok(bots.naive.answers.every(answer => answer.citations.length === 1))
    assert.ok(bots.careful.answers.every(answer => answer.citations.length === 2))
    assert.equal(demoExposedText(method), '单段客服每题引用一段客服资料，通常只答第一句。双段客服每题引用两段。' +
      `按这组题的要求，有 ${required.length} 题该交给人工。单段客服一次也没转，` +
      `双段客服转了 ${handoffCounts[1]} 次，漏了 ${required.length - handoffCounts[1]} 次。`)
  })

  await t.test('all four filters are operable once loaded and the live count is exposed', () => {
    for (const id of ['bot', 'verdict', 'category', 'disagreements']) {
      const control = byId(id)
      assert.ok(exposed(control) && control.tabIndex >= 0 &&
        demoAncestors(control).every(element => !element.disabled), `${id} must be usable after loading`)
    }
    assert.ok(exposed(result), 'The live result count must be exposed to assistive technology')
  })

  await t.test('the agreement conclusion comes first and explains the sole reason difference', () => {
    const title = byId('agreement-title')
    const note = byId('agreement-note')
    const section = visibleDemoElements(title.parentElement)
    const firstPercentage = section.findIndex(node => node.tag === 'dd' && demoExposedText(node).endsWith('%'))
    assert.ok(firstPercentage > 0 && section.indexOf(title) < section.indexOf(note) &&
      section.indexOf(note) < firstPercentage, '一致性结论应在标题后、百分比前')
    assert.equal(demoExposedText(title), '自动质检和另一次独立检查，结论一样吗？')
    const verdicts = { pass: 0, fail: 0 }
    const differences = []
    let total = 0
    for (const [bot, { report, labels }] of Object.entries(answerCheckBundle.bots)) {
      for (const check of report.cases) {
        const label = labels.find(row => row.case_id === check.case_id)
        total += 1
        if (check.verdict === label.verdict) verdicts[check.verdict] += 1
        const checkerReasons = check.reasons.map(reason => reason.label)
        const checkerOnly = checkerReasons.filter(reason => !label.reasons.includes(reason))
        const labelsOnly = label.reasons.filter(reason => !checkerReasons.includes(reason))
        if (checkerOnly.length || labelsOnly.length) {
          differences.push([bot, check.case_id, check.verdict, label.verdict, checkerOnly, labelsOnly])
        }
      }
    }
    assert.deepEqual(differences, [['naive', 'c26', 'fail', 'fail', ['BAD_CITATION'], []]])
    assert.deepEqual(note.children.map(demoExposedText), [
      '另一名评判者单独对照客服资料检查每个回答，这叫独立标注。',
      `${total} 个回答里，两边都判通过的有 ${verdicts.pass} 个，都判不通过的有 ${verdicts.fail} 个。`,
      '只有单段客服的第 26 题，两边都判不通过，给的理由却不同。客服漏说了洗衣机装好后不能无理由退货，只有自动质检还认为引用的原文不合要求。',
    ])
  })

  await t.test('checking and unchecking changes the listed cases and live count for each bot', () => {
    const allIds = answerCheckBundle.cases.map(({ id }) => id)
    const controls = visibleDemoElements(demoAncestors(disagreements).at(-1))
    const label = controls.find(node => node.tag === 'label' && node.attributes.get('for') === 'disagreements')
    const filterName = demoExposedText(label).trim()
    assert.equal(filterName, '只看不通过理由有分歧的题')
    function assertCases(botName, ids) {
      const listed = byId('cases').children.filter(node => node.tag === 'details')
      assert.equal(listed.length, ids.length, botName)
      assert.deepEqual(listed.map(node => node.children.find(child => child.tag === 'summary').textContent.split('，', 1)[0]),
        ids.map(id => `第 ${Number(id.slice(1))} 题`))
      const agreementFilter = disagreements.checked ? `，${filterName}` : ''
      const count = ids.length ? `找到 ${ids.length} 道题。` : '没有符合筛选条件的题目。'
      assert.equal(demoExposedText(result), `${botName}，全部判定，全部类别${agreementFilter}。${count}`)
    }

    assertCases('单段客服', allIds)
    changeDemoFilter(disagreements, 'checked', true)
    assertCases('单段客服', ['c26'])
    changeDemoFilter(bot, 'value', 'careful')
    assertCases('双段客服', [])
    changeDemoFilter(disagreements, 'checked', false)
    assertCases('双段客服', allIds)
  })
})

test('memory renders every step, including account B and the masked phone', async t => {
  const byId = await mountDemo(t, memoryDir, memoryBundle)
  assert.equal(byId('result-count').textContent, '共 6 步。')
  assert.deepEqual(byId('steps').children.map(step => step.children[0].textContent.split('，', 1)[0]), [
    '第 1 步', '第 2 步', '第 3 步', '第 4 步', '第 5 步', '第 6 步',
  ])
  const steps = byId('steps').children
  assert.ok(steps.every(step => step.tag === 'details' && step.children[0].tag === 'summary'))
  const orderPreference = [['订单筛选', '只看未发货订单。写入时间 北京时间，2026 年 1 月 1 日 8 时整']]
  const expectedPreferences = [
    orderPreference, orderPreference, '账户 B 没有已保存的偏好。',
    '账户 A 没有已保存的偏好。', '账户 A 没有已保存的偏好。',
    [['称呼', '王先生[手机号已遮盖]。写入时间 北京时间，2026 年 1 月 1 日 8 时 0 分 5 秒']],
  ]
  const conversations = ['第一次对话', '第二次对话', '第一次对话', null, '第三次对话', '第三次对话']
  for (const [index, step] of steps.entries()) {
    const { input, answer } = memoryBundle.steps[index]
    const [summary, body] = step.children
    const who = input.command === 'chat'
      ? `账户 ${input.account}，${conversations[index]}，顾客说：${input.message}`
      : '账户 A 执行清除全部偏好的命令（独立于会话）'
    assert.equal(demoDisclosureName(summary, byId), `第 ${index + 1} 步，${who}`)
    const [replyTitle, reply, preferenceTitle, preferences] = body.children
    const context = `第 ${index + 1} 步，账户 ${input.account}，`
    assert.equal(replyTitle.textContent, context + (input.command === 'chat' ? '客服回复' : '命令结果'))
    assert.equal(reply.textContent, answer, `第 ${index + 1} 步的回复`)
    assert.equal(preferenceTitle.textContent, `${context}保存的偏好`)
    const expected = expectedPreferences[index]
    if (typeof expected === 'string') {
      assert.equal(preferences.tag, 'p')
      assert.equal(preferences.textContent, expected)
    } else {
      assert.deepEqual(demoFacts(preferences), expected, `第 ${index + 1} 步的偏好`)
    }
  }
  assert.equal(steps[5].textContent.match(/\[手机号已遮盖\]/g).length, 3)
})

test('memory keyboard keeps focus while comparing the account A and account B steps', async t => {
  const byId = await mountDemo(t, memoryDir, memoryBundle)
  const [, second, third] = byId('steps').children
  const root = demoAncestors(second).at(-1)
  const keydowns = []
  for (const [number, step] of [[2, second], [3, third]]) {
    step.children[0].addEventListener('keydown', event => keydowns.push([number, event.key]))
  }
  function pressEnterOnStep(summary) {
    summary.focus()
    const event = new Event('keydown', { bubbles: true, cancelable: true })
    Object.defineProperties(event, { key: { value: 'Enter' }, target: { value: summary } })
    for (const node of demoAncestors(summary)) {
      node.dispatchEvent(event)
      if (event.cancelBubble) break
    }
    if (!event.defaultPrevented && root.activeElement === summary) pressDemoKey(root, 'Enter')
  }
  for (const { children: [summary] } of [second, third]) {
    pressEnterOnStep(summary)
    assert.equal(root.activeElement, summary, '展开后焦点应留在步骤标题上')
  }
  assert.ok(second.open && third.open, '第 2、3 步应同时展开')
  const headings = visibleDemoElements(byId('steps')).filter(node => node.tag === 'h3' &&
    demoAncestors(node).every(parent => parent.ariaHidden !== 'true' && parent.attributes.get('aria-hidden') !== 'true'))
    .map(node => node.textContent)
  assert.deepEqual(headings, [
    '第 2 步，账户 A，客服回复', '第 2 步，账户 A，保存的偏好',
    '第 3 步，账户 B，客服回复', '第 3 步，账户 B，保存的偏好',
  ])
  for (const [step, expected] of [[third, [true, false]], [second, [false, false]]]) {
    const [summary] = step.children
    pressEnterOnStep(summary)
    assert.equal(root.activeElement, summary, '收起后焦点应留在步骤标题上')
    assert.deepEqual([second.open, third.open], expected, '按回车只应切换当前步骤的展开状态')
  }
  assert.deepEqual(keydowns, [[2, 'Enter'], [3, 'Enter'], [3, 'Enter'], [2, 'Enter']],
    '每次回车都应触发当前步骤标题的按键事件')
})

test('memory speaks the saved UTC timestamp in Beijing time', async t => {
  const byId = await mountDemo(t, memoryDir, memoryBundle)
  const [first] = byId('steps').children
  const preferences = first.children[1].children[3]
  const time = preferences.children[0].children[1].children.find(node => node.tag === 'time')
  assert.equal(time.textContent, '北京时间，2026 年 1 月 1 日 8 时整')
  assert.equal(time.attributes.get('datetime'), '2026-01-01T00:00:00Z')
})

test('memory consent replay explains what happens after saving is disabled', async t => {
  const byId = await mountDemo(t, memoryDir, memoryBundle)
  const { first_answer, same_session_answer, new_session_answer } = memoryBundle.m2
  const [consentCard] = byId('consent').children
  const paragraphs = consentCard.children.filter(node => node.tag === 'p').map(demoExposedText)
  assert.doesNotMatch(demoExposedText(consentCard), /\bforget\b/i)
  assert.deepEqual(paragraphs, [
    '账户 A 的跨会话偏好保存：关闭。',
    '已关闭跨会话偏好保存。以前保存的偏好仍然保留。要删除，可另行清除全部偏好。',
    '跨会话保存的偏好：0 项。',
    first_answer, same_session_answer, new_session_answer,
  ])
  assert.deepEqual(same_session_answer.split('\n').slice(1), ['A-102（未发货）'])
  assert.deepEqual(new_session_answer.split('\n').slice(1), ['A-101（已发货）', 'A-102（未发货）'])
  assert.deepEqual(consentCard.children.filter(node => node.tag === 'h3').map(node => node.textContent), [
    '账户 A，说「以后只看未发货的」之后', '账户 A，在同一会话再次查询', '账户 A，换到新会话再查询',
  ])
})

test('memory consent replay has a plain message when no replay is available', async t => {
  const byId = await mountDemo(t, memoryDir, { ...memoryBundle, steps: [], m2: null })
  assert.equal(demoExposedText(byId('consent')), '没有偏好保存的回放。')
})

test('memory history names the conversation and explains the window budget', async t => {
  const byId = await mountDemo(t, memoryDir, memoryBundle)
  const { history } = memoryBundle.m2
  const [historyCard] = byId('history').children
  // The pinned Python export has 511 characters in the compact window payload.
  assert.equal(demoExposedText(historyCard.children[0]), '账户 A 的第一次对话保留了最近 6 轮对话和 1 条摘要。')
  assert.equal(demoExposedText(historyCard.children[1]),
    '这里估算的是对话记录的长度。每两个字符约算一个单位。这份记录约用 256 个单位，上限是 400 个。')
  assert.deepEqual(historyCard.children.filter(node => node.tag === 'h3').map(node => node.textContent), [
    '账户 A，第一次对话，较早的对话摘要', '账户 A，第一次对话，最近的对话',
  ])
  const summaryList = historyCard.children.find(node => node.tag === 'ul')
  assert.deepEqual(summaryList.children.map(node => node.textContent), history.summary.map(({ user }) => user))
  const turnList = historyCard.children.find(node => node.tag === 'ol')
  assert.deepEqual(turnList.children.map(node => node.children.map(paragraph => paragraph.textContent)),
    history.turns.map(({ user, reply }) => [`顾客：${user}`, `客服：${reply}`]))
})

test('memory audit names the conversation and leaves out preference values', async t => {
  const byId = await mountDemo(t, memoryDir, memoryBundle)
  const { audit } = memoryBundle.m2
  const [auditCard] = byId('audit').children
  const actions = { read: '读取', write: '写入', delete: '删除' }
  assert.match(auditCard.children[0].textContent, /^共 9 条/)
  const auditList = auditCard.children.find(node => node.tag === 'ul')
  assert.deepEqual(auditList.children.map(node => {
    const [time, ...facts] = node.children
    return [time.tag, time.attributes.get('datetime'), facts.join('')]
  }), audit.map(({ time, account, action }) =>
    ['time', time, `，${actions[action]}，账户 ${account}，第一次对话，订单筛选`]))
  assert.equal(auditList.children[0].children[0].textContent, '北京时间，2026 年 1 月 1 日 8 时整')
  assert.equal(auditList.children.at(-1).children[0].textContent, '北京时间，2026 年 1 月 1 日 8 时 0 分 9 秒')
})

test('watch speaks alert and request seconds in Beijing time', async t => {
  const byId = await mountDemo(t, watchDir, watchBundle)
  const [first, firstRecovery] = byId('alerts').children
  const [heading, body] = first.children
  const [, secondRequest] = body.children.find(node => node.tag === 'ul').children
  const times = [heading.children.find(node => node.tag === 'time'),
    secondRequest.children[1].children[0].children[1].children[0]]
  for (const time of times) {
    assert.equal(time.textContent, '北京时间，2026 年 11 月 27 日 10 时 0 分 45 秒')
    assert.equal(time.tag, 'time')
    assert.equal(time.attributes.get('datetime'), '2026-11-27T10:00:45+08:00')
  }

  const [recoveryHeading, recoveryBody] = firstRecovery.children
  const [request] = recoveryBody.children.find(node => node.tag === 'ul').children
  assert.equal(request.children[0].textContent, '请求编号 r0003')
  const recoveryTimes = [recoveryHeading.children.find(node => node.tag === 'time'),
    request.children[1].children[0].children[1].children[0]]
  for (const time of recoveryTimes) {
    assert.equal(time.textContent, '北京时间，2026 年 11 月 27 日 10 时 1 分 30 秒')
    assert.equal(time.tag, 'time')
    assert.equal(time.attributes.get('datetime'), '2026-11-27T10:01:30+08:00')
  }

  openDemoDetails(first)
  openDemoDetails(firstRecovery)
  const headings = visibleDemoElements(byId('alerts')).filter(node => node.tag === 'h3')
  assert.deepEqual(headings.map(demoExposedText), [
    '连续超时，模型 A，北京时间，2026 年 11 月 27 日 10 时 0 分 45 秒。对应的调用记录',
    '恢复，模型 A，北京时间，2026 年 11 月 27 日 10 时 1 分 30 秒。对应的调用记录',
  ])
})

const watchDisplayNames = {
  'user-1': '用户 1', 'user-2': '用户 2', 'user-3': '用户 3', 'model-a': '模型 A', 'model-b': '模型 B',
}

function assertDemoTable(table, title, columns, rows) {
  assert.equal(table.tag, 'table')
  const [caption, thead, tbody] = table.children
  assert.deepEqual([caption.tag, thead.tag, tbody.tag], ['caption', 'thead', 'tbody'])
  assert.equal(caption.textContent, title)
  const headers = thead.children[0].children
  assert.deepEqual(headers.map(cell => cell.textContent), columns)
  assert.ok(headers.every(cell => cell.tag === 'th' && cell.attributes.get('scope') === 'col'))
  for (const { children: [header, ...data] } of tbody.children) {
    assert.equal(header.tag, 'th')
    assert.equal(header.attributes.get('scope'), 'row')
    assert.ok(data.every(cell => cell.tag === 'td'))
  }
  assert.deepEqual(tbody.children.map(row => row.children.map(cell => cell.textContent)), rows)
}

test('watch renders both cost tables and the daily comparison flags with their numbers', async t => {
  const byId = await mountDemo(t, watchDir, watchBundle)
  const [users, models] = byId('cost').children
  assertDemoTable(users, '按用户看费用', ['用户', '费用', '未定价模型'], [
    ['用户 1', '106.6268 元', '无'], ['用户 2', '4.8868 元', '无'], ['用户 3', '5.1718 元', '无'],
  ])
  assertDemoTable(models, '按模型看费用', ['模型', '费用'], [
    ['模型 A', '107.0453 元'], ['模型 B', '9.6400 元'],
  ])
  const sumInTenThousandths = groups => Object.values(groups)
    .reduce((sum, { cost }) => sum + Math.round(cost * 10000), 0)
  const { by_user, by_model } = watchBundle.summary
  assert.equal(sumInTenThousandths(by_user) - sumInTenThousandths(by_model), 1)

  const nodes = visibleDemoElements(byId('cost').parentElement)
  const firstTableIndex = Math.min(nodes.indexOf(users), nodes.indexOf(models))
  assert.ok(firstTableIndex >= 0, '两张费用表都应显示')
  const explanation = nodes.slice(0, firstTableIndex).find(node => node.tag === 'p')
  assert.equal(demoExposedText(explanation),
    '费用使用虚构价格，未定价的调用不计入费用。两张表是同一批调用的两种分法。本例按用户合计和按模型合计，相差万分之一元。')

  const [{ children: [comparison, table] }] = byId('report').children
  assert.equal(comparison.textContent, '与前一天比较：变慢、成功率下降、费用上涨。')
  assertDemoTable(table, '日报指标', ['指标', '2026 年 11 月 28 日', '2026 年 11 月 27 日'], [
    ['调用数', '5', '200'], ['延迟 p95（毫秒）', '2600', '1687'], ['成功率', '40.00%', '92.50%'],
    ['费用', '80.1425 元', '36.5428 元'], ['输入 token', '50', '2374'], ['输出 token', '20020', '7567'],
    ['未定价模型数', '0', '0'],
  ])
  assert.deepEqual(table.children[1].children[0].children.slice(1).map(cell => {
    const [time] = cell.children
    return [time.tag, time.attributes.get('datetime')]
  }), [['time', '2026-11-28'], ['time', '2026-11-27']])
})

test('watch keeps unpriced calls distinct from zero cost and shows a report without a prior day', async t => {
  const bundle = structuredClone(watchBundle)
  bundle.summary.by_user['user-1'].unpriced_models = ['model-b']
  Object.assign(bundle.summary.by_user['user-2'], { cost: '未定价', unpriced_models: ['model-b'] })
  bundle.summary.by_user['user-3'].cost = 0
  bundle.summary.by_model['model-b'].cost = '未定价'
  bundle.report.comparison = { previous: null, previous_date: '2026-11-27', message: '没有前一天的数据', flags: [] }
  const byId = await mountDemo(t, watchDir, bundle)
  const [users, models] = byId('cost').children
  assertDemoTable(users, '按用户看费用', ['用户', '费用', '未定价模型'], [
    ['用户 1', '106.6268 元', '模型 B'], ['用户 2', '未定价', '模型 B'], ['用户 3', '0.0000 元', '无'],
  ])
  assertDemoTable(models, '按模型看费用', ['模型', '费用'], [
    ['模型 A', '107.0453 元'], ['模型 B', '未定价'],
  ])
  const [{ children: [comparison, table] }] = byId('report').children
  assert.equal(comparison.textContent, '与前一天比较：没有前一天的数据。')
  assert.deepEqual(table.children[1].children[0].children.map(cell => cell.textContent), ['指标', '2026 年 11 月 28 日'])
})

test('watch explains waiting times before the tables and still shows the timeout duration', async t => {
  const byId = await mountDemo(t, watchDir, watchBundle)
  const overview = byId('overview')
  const firstTable = visibleDemoElements(overview).find(node => node.tag === 'table')
  const nodes = visibleDemoElements(overview.parentElement)
  assert.ok(firstTable)
  const [explanation] = nodes.slice(0, nodes.indexOf(firstTable))
    .filter(node => node.tag === 'p' && node !== byId('overview-status'))
  assert.equal(demoExposedText(explanation),
    '汇总表和日报只用成功的请求计算等待时间。单条超时记录也会显示它等了多久。' +
    'p50 表示约一半成功请求在这个时间内完成，p95 表示约百分之九十五在这个时间内完成。' +
    '输入和输出用 token 计数，这是模型计算文字用量的单位。')

  const [firstAlert] = byId('alerts').children
  openDemoDetails(firstAlert)
  const [firstRequest] = visibleDemoElements(firstAlert).filter(node => node.tag === 'li')
  assert.equal(demoExposedText(firstRequest.children[0]), '请求编号 r0001')
  const facts = Object.fromEntries(demoFacts(firstRequest.children[1], demoExposedText))
  assert.equal(facts['状态'], '超时')
  assert.equal(facts['延迟（毫秒）'], '1237')
})

test('watch renders scoped tables and keeps the live alert list in sync with the control', async t => {
  const byId = await mountDemo(t, watchDir, watchBundle)
  assert.match(byId('overview-status').textContent, /205 次有效调用.*2 行/)

  const { summary, alerts } = watchBundle
  const optionLabels = { '': '全部类型', timeout_streak: '连续超时', recovered: '恢复', budget_exceeded: '用量超额' }
  const statusLabels = { ok: '成功', timeout: '超时', error: '错误' }

  await t.test('both summary tables provide the correct headers and values under each heading', () => {
    const tables = byId('overview').children
    assert.deepEqual(tables.map(table => table.children[0].textContent), ['按用户汇总', '按模型汇总'])
    const metrics = {
      '调用数': 'calls', '成功率': 'success_rate', '超时数': 'timeouts', '错误数': 'errors',
      '延迟 p50（毫秒）': 'p50_ms', '延迟 p95（毫秒）': 'p95_ms', '输入 token': 'tokens_in', '输出 token': 'tokens_out',
    }
    for (const [index, groups] of [summary.by_user, summary.by_model].entries()) {
      const table = tables[index]
      assert.equal(table.tag, 'table')
      const [caption, thead, tbody] = table.children
      assert.deepEqual([caption.tag, thead.tag, tbody.tag], ['caption', 'thead', 'tbody'])
      const colHeaders = thead.children[0].children
      const groupIds = Object.keys(groups)
      assert.deepEqual(colHeaders.map(cell => cell.textContent),
        ['指标', ...groupIds.map(id => watchDisplayNames[id])], caption.textContent)
      assert.ok(colHeaders.every(cell => cell.tag === 'th' && cell.attributes.get('scope') === 'col'))
      assert.deepEqual(tbody.children.map(row => row.children[0].textContent), Object.keys(metrics), caption.textContent)
      for (const { children: [header, ...cells] } of tbody.children) {
        const metric = metrics[header.textContent]
        assert.equal(header.tag, 'th')
        assert.equal(header.attributes.get('scope'), 'row')
        assert.equal(cells.length, colHeaders.length - 1)
        for (const [column, cell] of cells.entries()) {
          const group = groupIds[column]
          const value = groups[group][metric]
          const expected = metric === 'success_rate' ? `${Math.round(value * 1000) / 10}%` : String(value)
          assert.equal(cell.tag, 'td')
          assert.equal(cell.textContent, expected, `${caption.textContent} / ${group} / ${header.textContent}`)
        }
      }
    }
  })

  function assertAlerts(expected) {
    const details = byId('alerts').children
    assert.deepEqual(details.map(({ tag, children: [heading] }) => {
      const [type, subject, time] = heading.children
      return [tag, heading.tag, type.textContent + subject, time.tag, time.attributes.get('datetime')]
    }), expected.map(alert => [
      'details', 'summary', `${optionLabels[alert.type]}，${watchDisplayNames[alert.model ?? alert.user]}，`, 'time', alert.ts,
    ]))
    const type = byId('alert-type').value
    assert.equal(byId('result-count').textContent, `${optionLabels[type]}，共 ${expected.length} 条事件。`)
  }

  await t.test('each alert shows the fields for each referenced request', () => {
    assertAlerts(alerts)
    for (const [index, { request_ids: ids, records }] of alerts.entries()) {
      const detail = byId('alerts').children[index]
      const trace = detail.children[1].children.find(node => node.tag === 'ul')
      assert.deepEqual(trace.children.map(item => item.children[0].textContent), ids.map(id => `请求编号 ${id}`))
      for (const [position, id] of ids.entries()) {
        const record = records.find(item => item.request_id === id)
        const item = trace.children[position]
        assert.equal(item.tag, 'li')
        assert.ok(item.children[1], `请求 ${id} 缺少调用明细`)
        const facts = item.children[1]
        const [timeLabel, timeValue] = facts.children[0].children
        const [time] = timeValue.children
        assert.equal(timeLabel.textContent, '时间')
        assert.equal(time.tag, 'time')
        assert.equal(time.attributes.get('datetime'), record.ts)
        assert.deepEqual(demoFacts(facts).slice(1), [
          ['用户', watchDisplayNames[record.user]], ['模型', watchDisplayNames[record.model]], ['状态', statusLabels[record.status]],
          ['延迟（毫秒）', String(record.latency_ms)], ['输入 token', String(record.tokens_in)], ['输出 token', String(record.tokens_out)],
        ], `请求 ${id} 的调用明细`)
      }
    }
  })

  await t.test('both budget alert bodies show the Chinese date and its original datetime', () => {
    const budgetAlerts = byId('alerts').children.filter((_, index) => alerts[index].type === 'budget_exceeded')
    assert.deepEqual(budgetAlerts.map(({ children: [, body] }) => {
      const [budget] = body.children
      assert.equal(budget.tag, 'p')
      const [date] = budget.children
      assert.equal(date.tag, 'time')
      return [date.textContent, date.attributes.get('datetime')]
    }), [
      ['2026 年 11 月 27 日', '2026-11-27'],
      ['2026 年 11 月 28 日', '2026-11-28'],
    ])
  })

  await t.test('selecting each displayed option changes the alert events and live count', () => {
    const control = byId('alert-type')
    assert.ok(demoAncestors(control).every(node => !node.hidden && !node.disabled))
    const options = control.children.filter(node => node.tag === 'option')
    assert.deepEqual(options.map(option => [option.value, option.textContent]), Object.entries(optionLabels))
    for (const option of options) {
      changeDemoFilter(control, 'value', option.value)
      assertAlerts(alerts.filter(alert => option.value === '' || alert.type === option.value))
    }
  })
})

test('QAI featured card identifies team ownership, responsibility and delivery', () => {
  const card = featuredCard('qai')
  assert.equal(text(elements(card, withClass('kind'))[0]), '团队业务 · 本人参与')
  assert.equal(text(featuredTitleButton(card), true), 'QAI · 团队内部模型中转站')
  assert.ok(text(card).includes('负责功能实现'))
  assert.equal(text(elements(card, withClass('card-status'))[0]), '两周交付 · 团队内部在用')
})

test('QAI detail identifies team ownership, responsibility and delivery', () => {
  const detail = parse(notes.qai, { parseMode: 'html' })
  assert.equal(text(elements(detail, withClass('eyebrow'))[0]), '团队内部工具')
  assert.equal(text(elements(detail, node => node.tag === 'h2')[0]), 'QAI · 团队内部模型中转站')
  const facts = elements(detail, node => node.tag === 'dd').map(node => text(node))
  assert.ok(facts.includes('内部工具 · 负责功能实现'))
  assert.ok(facts.includes('两周交付 · 团队内部在用'))
})

function hasPrivatePhonePrefix(source) {
  return source.includes('176')
}

test('resume sources omit the private phone prefix', () => {
  for (const entry of readdirSync(resumeDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const source = readFileSync(join(entry.parentPath, entry.name))
    assert.ok(!hasPrivatePhonePrefix(source), entry.name)
  }
})

test('resume privacy check detects a synthetic occurrence of the private phone prefix', () => {
  assert.equal(hasPrivatePhonePrefix(Buffer.from('tel:176-SYNTHETIC')), true)
  assert.equal(hasPrivatePhonePrefix(Buffer.from('tel:TEST-ONLY')), false)
})

test('public demo and other public text omit private machine details', () => {
  assertPublicPrivacy(readFiles(publicDir))
})

test('public privacy check rejects synthetic machine details in a fixture', () => {
  const fixture = new Map([
    ['mini-exchange-demo/data/example.json', JSON.stringify({ path: '/Volumes/SyntheticDisk/tools/go' })],
    ['mini-exchange-demo/example.js', 'http://synthetic-machine.local:1234'],
    ['data/example-ip.json', '192.0.2.12'],
    ['data/example-ipv6.json', '[2001:db8::42]'],
    ['data/example-note.json', 'Owner 2000-01-01 授权'],
  ])
  assert.throws(() => assertPublicPrivacy(fixture), error => {
    assert.match(error.message, /mini-exchange-demo\/data\/example\.json: local absolute path/)
    assert.match(error.message, /mini-exchange-demo\/example\.js: local hostname/)
    assert.match(error.message, /data\/example-ip\.json: IP address/)
    assert.match(error.message, /data\/example-ipv6\.json: IP address/)
    assert.match(error.message, /data\/example-note\.json: one-off authorization note/)
    return true
  })
})

test('public privacy check rejects an undated prior approval note on its own', () => {
  const fixture = new Map([['example.txt', '需要 Owner 先批准引入依赖']])
  assert.throws(() => assertPublicPrivacy(fixture), /example\.txt: one-off authorization note/)
})

test('public privacy check rejects a local tool path on its own', () => {
  const fixture = new Map([['example.txt', '/usr/local/go/bin/go']])
  assert.throws(() => assertPublicPrivacy(fixture), /example\.txt: local absolute path/)
})

test('knowledge map remains a private project with only a fictional public illustration', () => {
  const map = records.find(project => project.id === 'wildheart')
  assert.equal(map.title, '知识地图')
  assert.equal(map.visibility, 'private')
  assert.equal(map.openSource, false)
  assert.match(notes.wildheart, /虚构/)
  assert.match(notes.wildheart, /私有项目/)
  assert.doesNotMatch(notes.wildheart, /<a\b|download|kuangye-heart|localhost|file:\/\//i)
  for (const html of Object.values(notes)) assert.doesNotMatch(html, /<script\b|\son\w+\s*=|javascript:|file:\/\/|\/Volumes\/|\/Users\//i)
})

test('journey catalog card states the same scenario count as the exported demo', () => {
  const { scenarios } = readBundle(journeyDir)
  const numerals = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
  const intro = records.find(record => record.id === 'support-journey').intro
  assert.ok(intro.startsWith(`用${numerals[scenarios.length]}个虚构场景`), intro)
})

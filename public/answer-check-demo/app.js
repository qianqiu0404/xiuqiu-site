import {
  agreementView, caseLabel, CATEGORY_NAMES, citationLabel, compareReports, filterCases, handoffSummary, LABEL_NAMES, VERDICT_NAMES,
} from './model.js'

const BOT_NAMES = { naive: '单段客服', careful: '双段客服', 'qwen-local': '本地开源模型（真实）' }

const byId = id => document.getElementById(id)
const botSelect = byId('bot')
const verdictSelect = byId('verdict')
const categorySelect = byId('category')
const disagreements = byId('disagreements')
const disagreementsLabel = byId('disagreements-label').textContent.trim()
const resultCount = byId('result-count')
let renderedCases = new Map()

function el(tag, className, ...children) {
  const node = document.createElement(tag)
  if (className) node.className = className
  for (const child of children) node.append(child instanceof Node ? child : String(child))
  return node
}

function facts(items) {
  return el('dl', 'facts', ...items.map(([name, value]) =>
    el('div', 'fact', el('dt', '', name), el('dd', '', value))))
}

function scoreCard(bot, { total, pass, by_reason: counts }) {
  return el('article', 'card round', el('h3', '', BOT_NAMES[bot]),
    el('p', 'score', `${total} 题中，`, el('strong', '', pass), ` 题通过，${total - pass} 题不通过。`),
    el('p', 'muted', '同一道题可能计入多项原因。'),
    facts(Object.entries(LABEL_NAMES).map(([code, name]) => [name, counts[code]])))
}

function percent(value) {
  return value === null ? '无可计算样本' : `${Number((value * 100).toFixed(1))}%`
}

function agreementCard(bot, { confusion, precision, recall }) {
  return el('article', 'card round', el('h3', '', BOT_NAMES[bot]), facts([
    ['两边都判不通过', confusion.both_fail],
    ['只有质检判不通过', confusion.checker_only_fail],
    ['只有标注判不通过', confusion.labels_only_fail],
    ['两边都判通过', confusion.both_pass],
    ['精确率', percent(precision)],
    ['召回率', percent(recall)],
  ]))
}

function caseDetails(item) {
  const number = caseLabel(item.id)
  const checkVerdict = VERDICT_NAMES[item.check.verdict]
  const labelVerdict = VERDICT_NAMES[item.label.verdict]
  const question = /[。！？!?]$/u.test(item.question) ? item.question : `${item.question}。`
  const summary = el('summary', '', el('span', 'case-id', number), `，${question}`,
    el('span', 'case-meta', `类别，${item.categoryName}。质检${checkVerdict}。`))
  const citations = item.citations.length > 0
    ? el('ul', 'citations', ...item.citations.map(({ id, text }) => el('li', '',
      el('span', 'case-id', citationLabel(id)), el('blockquote', '', text ?? '知识库中没有这段出处。'))))
    : el('p', '', '没给出处。')
  const checkReasons = item.check.reasons.length > 0
    ? el('ul', '', ...item.check.reasons.map(({ name, detail }) => el('li', '', el('strong', '', name), `。${detail}`)))
    : el('p', '', '没有不通过的原因。')
  const labelReasons = item.label.reasons.join('、') || '没有不通过的原因'
  const agreement = `判定${item.verdictAgrees ? '一致' : '不一致'}，原因${item.reasonDifferences.length ? '不一致' : '一致'}。`

  return el('details', 'card case', summary, el('div', 'case-body',
    el('h3', '', `${number}，机器人回答`), el('p', 'answer', item.answer),
    el('p', 'muted', item.handoff ? '已转人工。' : '未转人工。'),
    el('h3', '', `${number}，引用的客服资料`), citations,
    el('h3', '', `${number}，质检结果，${checkVerdict}`), checkReasons,
    el('h3', '', `${number}，独立标注，${labelVerdict}`), el('p', '', `${labelReasons}。`),
    el('p', 'agreement', agreement)))
}

function renderOverview(bundle) {
  const entries = Object.entries(bundle.bots)
  byId('scores').replaceChildren(...entries.map(([bot, { report }]) => scoreCard(bot, report.summary)))
  const { naive, careful } = bundle.bots
  const { improved, regressed } = compareReports(naive.report, careful.report)
  const comparison = byId('comparison')
  const { total, pass: naivePass } = naive.report.summary
  const { pass: carefulPass } = careful.report.summary
  const regression = regressed ? `有 ${regressed} 题从通过变为不通过。` : '没有题从通过变为不通过。'
  comparison.textContent = `同样的 ${total} 题，单段客服通过质检 ${naivePass} 题，双段客服通过 ${carefulPass} 题。` +
    `逐题比较，有 ${improved} 题从不通过变为通过，${regression}`
  comparison.hidden = false

  const handoffs = handoffSummary(bundle)
  const naiveHandoff = handoffs.naive ? `转了 ${handoffs.naive} 次` : '一次也没转'
  byId('handoffs').textContent = `按这组题的要求，有 ${handoffs.required} 题该交给人工。` +
    `单段客服${naiveHandoff}，双段客服转了 ${handoffs.careful} 次，漏了 ${handoffs.required - handoffs.careful} 次。`

  renderAgreement(bundle, entries)

  const source = byId('source')
  source.append('数据来源：', bundle.source.repo, '，提交 ', el('code', '', bundle.source.commit), '。')
  source.hidden = false
}

function renderAgreement(bundle, entries) {
  const agreements = entries.map(([bot]) => [bot, agreementView(bundle, bot)])
  byId('agreement').replaceChildren(...agreements.map(([bot, view]) => agreementCard(bot, view)))
  const bothPass = agreements.reduce((sum, [, { confusion }]) => sum + confusion.both_pass, 0)
  const bothFail = agreements.reduce((sum, [, { confusion }]) => sum + confusion.both_fail, 0)
  const answers = entries.reduce((sum, [, { report }]) => sum + report.summary.total, 0)
  const reasonCases = agreements.flatMap(([bot, view]) => view.reasonCases.map(item => [bot, item]))
  const note = byId('agreement-note')
  note.append(
    el('p', '', '另一名评判者单独对照客服资料检查每个回答，这叫独立标注。'),
    el('p', '', `${answers} 个回答里，两边都判通过的有 ${bothPass} 个，都判不通过的有 ${bothFail} 个。`),
  )
  const differentVerdicts = answers - bothPass - bothFail
  if (differentVerdicts > 0) {
    note.append(el('p', '', `两边判定不同的有 ${differentVerdicts} 个。`))
  }
  for (const [bot, item] of reasonCases) {
    const question = `${BOT_NAMES[bot]}的${caseLabel(item.id)}`
    const only = reasonCases.length === 1 ? '只有' : ''
    const explanation = bot === 'naive' && item.id === 'c26' && item.check.verdict === 'fail' &&
      item.verdictAgrees && item.reasonDifferences.join() === 'BAD_CITATION'
      ? '两边都判不通过，给的理由却不同。客服漏说了洗衣机装好后不能无理由退货，只有自动质检还认为引用的原文不合要求。'
      : '两边给的不通过理由有分歧。'
    note.append(el('p', '', `${only}${question}，${explanation}`))
  }
  note.hidden = false
}

function agreedCount({ confusion }) {
  return confusion.both_fail + confusion.both_pass
}

function renderRealModel(bundle) {
  const real = bundle.real_model
  if (!real) return
  const final = real.report.summary
  const first = real.first_summary
  const held = real.heldout_summary
  byId('real-model').replaceChildren(
    el('p', '', `用本机运行的开源模型 ${real.model} 回答同样的 ${final.total} 题，回答已录下，这里只是回放。`),
    el('p', '', `第一次只通过 ${first.pass} 题：${first.by_reason.BAD_CITATION} 题把提示词里的示例格式照抄，引用编号写错；` +
      `${first.by_reason.NEEDLESS_HANDOFF} 题本能直接回答却转了人工。问题出在提示词，不在模型。`),
    el('p', '', `改了提示词之后通过 ${final.pass} 题。另外 ${held.total} 道没参与调整的题只跑了一次，通过 ${held.pass} 题。`),
    el('p', '', `和独立标注比，只用规则时结论一致 ${agreedCount(real.agree)} 条。让模型只判按意思才能判断的三类后，` +
      `一致 ${agreedCount(real.judged_agree)} 条。判定模型和回答模型是同一个，所以模型判定只是第二意见。`),
    el('p', '', '在下面“逐题看”的机器人选项里选“本地开源模型（真实）”，可以逐题看它的原始回答和质检结果。'),
  )
  byId('real-model-section').hidden = false
  botSelect.add(new Option(BOT_NAMES['qwen-local'], 'qwen-local'))
}

function withRealModel(bundle) {
  return bundle.real_model ? { ...bundle, bots: { ...bundle.bots, 'qwen-local': bundle.real_model } } : bundle
}

function renderCases(bundle) {
  const bot = botSelect.value
  const verdict = verdictSelect.value
  const category = categorySelect.value
  const disagreementsOnly = disagreements.checked
  const cases = filterCases(bundle, { bot, verdict, category, disagreementsOnly })
  const filters = [BOT_NAMES[bot], VERDICT_NAMES[verdict] ?? '全部判定', CATEGORY_NAMES[category] ?? '全部类别']
  if (disagreementsOnly) filters.push(disagreementsLabel)
  renderedCases = new Map(cases.map(item => {
    const details = caseDetails(item)
    details.open = renderedCases.get(item.id)?.open ?? false
    return [item.id, details]
  }))
  byId('cases').replaceChildren(...renderedCases.values())
  const count = cases.length ? `找到 ${cases.length} 道题。` : '没有符合筛选条件的题目。'
  resultCount.textContent = `${filters.join('，')}。${count}`
}

async function start() {
  resultCount.textContent = '正在加载演示数据。'
  try {
    const response = await fetch(new URL('./data/bundle.json', import.meta.url))
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const bundle = await response.json()
    for (const [value, name] of Object.entries(CATEGORY_NAMES)) {
      categorySelect.add(new Option(name, value))
    }
    renderOverview(bundle)
    renderRealModel(bundle)
    const caseBundle = withRealModel(bundle)
    renderCases(caseBundle)
    byId('filters').addEventListener('change', () => renderCases(caseBundle))
    byId('filter-controls').disabled = false
  } catch {
    resultCount.textContent = '演示数据加载失败。请刷新页面重试。'
  }
}

start()

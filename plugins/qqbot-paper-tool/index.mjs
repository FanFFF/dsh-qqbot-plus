/**
 * qqbot-paper-tool — academic paper search/read via free metadata APIs.
 *
 * Sources:
 *   - OpenAlex (no key, broad coverage, abstracts + OA links)
 *   - arXiv (no key, preprints, PDF links)
 *
 * It returns metadata/abstracts and open-access links. It does not bypass
 * paywalls and does not download PDFs from publishers.
 */
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'qqbot-paper-tool'
export const inject = ['tools']

const TOOL_SEARCH = 'paper_search'
const TOOL_READ = 'paper_read'
const UA = 'dsh-qqbot-paper-tool/0.1 (mailto:qqbot@example.com)'

function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

function clip(s, n) {
  const t = clean(s)
  return t.length > n ? t.slice(0, n) + '…' : t
}

function abstractOf(work) {
  const inv = work?.abstract_inverted_index
  if (!inv || typeof inv !== 'object') return ''
  const pos = []
  for (const [word, idxs] of Object.entries(inv)) {
    if (!Array.isArray(idxs)) continue
    for (const i of idxs) if (Number.isInteger(i)) pos.push([i, word])
  }
  pos.sort((a, b) => a[0] - b[0])
  return clean(pos.map(([, w]) => w).join(' '))
}

function authorsOf(work) {
  return (work?.authorships ?? [])
    .map(a => a?.author?.display_name)
    .filter(Boolean)
    .slice(0, 6)
}

function paperOf(work) {
  return {
    id: String(work?.id ?? ''),
    title: clean(work?.display_name || work?.title || '(无标题)'),
    year: work?.publication_year ?? null,
    doi: String(work?.doi ?? '').replace(/^https?:\/\/doi\.org\//i, ''),
    authors: authorsOf(work),
    venue: clean(work?.primary_location?.source?.display_name || ''),
    citations: Number(work?.cited_by_count ?? 0),
    oaUrl: clean(work?.open_access?.oa_url || work?.best_oa_location?.pdf_url || ''),
    abstract: abstractOf(work),
  }
}

async function fetchJson(url, timeoutMs, headers = {}) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json', ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return await res.json()
}

async function fetchText(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/atom+xml,text/xml,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return await res.text()
}

const textCache = new Map()

function scriptDir() {
  return dirname(fileURLToPath(import.meta.url))
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`${error.message}${stderr ? ` | ${String(stderr).slice(0, 300)}` : ''}`))
        return
      }
      resolve(String(stdout))
    })
  })
}

async function downloadPdf(url, cacheDir, timeoutMs) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/pdf,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`PDF HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 1024 || buf.subarray(0, 4).toString('ascii') !== '%PDF') {
    throw new Error('not a PDF response')
  }
  if (buf.length > 30 * 1024 * 1024) throw new Error(`PDF too large (${buf.length} bytes)`)
  await mkdir(cacheDir, { recursive: true })
  const path = join(cacheDir, `${createHash('sha1').update(buf).digest('hex').slice(0, 16)}.pdf`)
  await writeFile(path, buf)
  return path
}

async function extractPdfText(pdfPath, pythonBin, maxChars, timeoutMs) {
  const script = join(scriptDir(), 'pdf_extract.py')
  const out = await run(pythonBin, [script, pdfPath, String(maxChars)], timeoutMs)
  const data = JSON.parse(out)
  return {
    pages: Number(data.pages) || 0,
    chars: Number(data.chars) || 0,
    text: String(data.text || '').trim(),
  }
}

function openAlexFilter(yearFrom, openAccess) {
  const filters = []
  if (yearFrom) filters.push(`from_publication_date:${yearFrom}-01-01`)
  if (openAccess) filters.push('is_oa:true')
  return filters.join(',')
}

async function searchOpenAlex(query, limit, opts, timeoutMs) {
  const params = new URLSearchParams({
    search: query,
    'per-page': String(limit),
  })
  const filter = openAlexFilter(opts.yearFrom, opts.openAccess)
  if (filter) params.set('filter', filter)
  const data = await fetchJson(`https://api.openalex.org/works?${params}`, timeoutMs)
  return (data.results ?? []).map(paperOf)
}

function parseArxiv(xml) {
  const out = []
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1]
    const get = (tag) => {
      const x = e.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
      return x ? clean(x[1].replace(/<[^>]+>/g, ' ')) : ''
    }
    const id = get('id')
    const title = get('title')
    const summary = get('summary')
    const published = get('published')
    const authors = [...e.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/g)]
      .map(x => clean(x[1])).slice(0, 6)
    out.push({
      id, title, year: published ? published.slice(0, 4) : null,
      authors, venue: 'arXiv', citations: 0,
      oaUrl: id.replace(/^http:/, 'https:').replace('/abs/', '/pdf/') + '.pdf',
      abstract: summary,
    })
  }
  return out
}

async function searchArxiv(query, limit, timeoutMs) {
  const q = encodeURIComponent(query)
  const xml = await fetchText(`https://export.arxiv.org/api/query?search_query=all:${q}&max_results=${limit}`, timeoutMs)
  return parseArxiv(xml)
}

function formatList(query, papers) {
  const lines = [`【论文搜索】${query}`]
  if (!papers.length) {
    lines.push('没有搜到匹配论文。可以换英文关键词、作者名或 DOI。')
    return lines.join('\n')
  }
  papers.forEach((p, i) => {
    const meta = [p.year, p.venue, p.citations ? `引用 ${p.citations}` : ''].filter(Boolean).join(' · ')
    lines.push(`${i + 1}. ${p.title}`)
    if (meta) lines.push(`   ${meta}`)
    if (p.authors.length) lines.push(`   作者：${p.authors.join(', ')}`)
    if (p.doi) lines.push(`   DOI: ${p.doi}`)
    if (p.oaUrl) lines.push(`   开放获取: ${p.oaUrl}`)
    if (p.abstract) lines.push(`   摘要：${clip(p.abstract, 420)}`)
  })
  lines.push('')
  lines.push('注：只返回公开元数据/摘要和开放获取链接；付费论文不绕过出版商。')
  return lines.join('\n')
}

async function formatOne(raw, p, args, runtime) {
  const { cacheDir, pythonBin, timeoutMs } = runtime
  const lines = [formatList(raw, [p])]
  const wantFull = args?.full_text !== false
  if (!wantFull) return lines.join('\n')
  if (!p.oaUrl) {
    lines.push('\n这篇没有开放获取 PDF 链接，只能提供上面的摘要/元数据。')
    return lines.join('\n')
  }
  try {
    const maxChars = Math.min(Math.max(Number(args?.max_chars) || 7000, 1000), 12000)
    const key = `${p.oaUrl}|${maxChars}`
    let full = textCache.get(key)
    if (!full) {
      const pdf = await downloadPdf(p.oaUrl, cacheDir, Math.max(timeoutMs, 60000))
      full = await extractPdfText(pdf, pythonBin, maxChars, 30000)
      textCache.set(key, full)
    }
    if (!full.text) {
      lines.push(`\n已下载开放获取 PDF（${full.pages} 页），但没有抽取到可用文字（可能是扫描版）。`)
    } else {
      lines.push(`\n正文摘录（来自开放获取 PDF，共 ${full.pages} 页，全文 ${full.chars} 字符；已截取前 ${full.text.length} 字符）：`)
      lines.push(full.text)
    }
  } catch (e) {
    lines.push(`\n开放获取 PDF 下载/解析失败：${e instanceof Error ? e.message : String(e)}`)
  }
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  const tools = ctx.get('tools')
  const pythonBin = String(config.pythonBin ?? process.env.QQBOT_PYTHON ?? 'python3')
  const cacheDir = String(config.cacheDir ?? join(process.cwd(), 'downloads', 'papers'))
  const maxFullChars = Math.min(Math.max(Number(config.maxFullChars) || 7000, 1000), 12000)
  if (!tools?.register) {
    ctx.logger?.warn('[qqbot-paper-tool] tools 服务不可用，工具未注册')
    return
  }

  const timeoutMs = 20000

  const searchTool = {
    name: TOOL_SEARCH,
    description: 'Search academic papers by title, keyword, author or topic. Uses OpenAlex (broad coverage) with arXiv fallback. Returns titles, authors, year, venue, citation count, DOI, open-access PDF links and abstracts. Use this when the user asks for papers/literature/DOI/arXiv, instead of a generic web search. It cannot access paywalled full text.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query: title, keywords, author, or topic.' },
        limit: { type: 'integer', description: 'Number of papers (default 5, max 10).' },
        year_from: { type: 'integer', description: 'Optional minimum publication year.' },
        open_access: { type: 'boolean', description: 'Only return open-access papers when true.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const query = clean(args.query)
      if (!query) throw new Error('paper_search: query 不能为空')
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 10)
      const opts = {
        yearFrom: Number.isInteger(args.year_from) ? args.year_from : 0,
        openAccess: args.open_access === true,
      }
      let papers = []
      try {
        papers = await searchOpenAlex(query, limit, opts, timeoutMs)
      } catch { /* fallback */ }
      if (!papers.length) {
        try {
          papers = await searchArxiv(query, limit, timeoutMs)
        } catch { /* ignore */ }
      }
      return { text: formatList(query, papers) }
    },
  }

  const readTool = {
    name: TOOL_READ,
    description: 'Read one paper by DOI, OpenAlex ID, or arXiv ID/URL. Returns metadata and abstract, then (by default) downloads the open-access PDF and extracts the first part of the body text. Paywalled papers return metadata/abstract only; it does not bypass paywalls.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'DOI (10.xxxx/...), OpenAlex ID (W...), or arXiv ID/URL.' },
        full_text: { type: 'boolean', description: 'Download the open-access PDF and extract the first part of the body text. Default true; paywalled papers still return only metadata/abstract.' },
        max_chars: { type: 'integer', description: 'Max extracted characters (default 7000, max 12000).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args) {
      const raw = clean(args.id)
      if (!raw) throw new Error('paper_read: id 不能为空')
      if (/arxiv/i.test(raw) || /^\d{4}\.\d{4,5}(v\d+)?$/.test(raw)) {
        const id = raw.replace(/^arxiv:\s*/i, '').replace(/^https?:\/\/arxiv\.org\/(abs|pdf)\//i, '')
        const xml = await fetchText(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}&max_results=1`, timeoutMs)
        const [p] = parseArxiv(xml)
        if (!p) return { text: `没有找到 arXiv:${id}` }
        return { text: await formatOne(id, p, args, { cacheDir, pythonBin, timeoutMs }) }
      }
      let work
      if (/^W\d+$/i.test(raw)) {
        work = await fetchJson(`https://api.openalex.org/works/${encodeURIComponent(raw)}`, timeoutMs)
      } else {
        const doi = raw.replace(/^https?:\/\/doi\.org\//i, '').replace(/^doi:\s*/i, '')
        work = await fetchJson(`https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`, timeoutMs)
      }
      const p = paperOf(work)
      return { text: await formatOne(raw, p, args, { cacheDir, pythonBin, timeoutMs }) }
    },
  }

  tools.register(searchTool)
  tools.register(readTool)
  console.log(`[qqbot-paper-tool] ${TOOL_SEARCH} / ${TOOL_READ} 已注册`)
  ctx.logger?.info(`[qqbot-paper-tool] ${TOOL_SEARCH} / ${TOOL_READ} 已注册`)
}

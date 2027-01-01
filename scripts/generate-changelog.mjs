import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = resolve(SCRIPT_DIR, '..')
const REPO_URL = 'https://github.com/tsukikosama/moyu-mobile'

const SECTION_DEFS = [
  { key: 'feat', title: '✨ 新增功能' },
  { key: 'fix', title: '🐛 问题修复' },
  { key: 'improve', title: '🚀 优化改进' },
  { key: 'other', title: '🔧 其他变更' }
]

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  })
}

function parseVersionBumps(cwd) {
  const bumps = new Map()
  try {
    const out = runGit(
      ['log', '--reverse', '--format=COMMIT:%H', '-p', '-U0', '--', 'package.json'],
      cwd
    )
    let currentHash = ''
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('COMMIT:')) {
        currentHash = line.slice('COMMIT:'.length).trim()
        continue
      }
      const match = line.match(/^\+\s*"version"\s*:\s*"([^"]+)"/)
      if (match && currentHash) {
        bumps.set(currentHash, match[1].replace(/^v/i, ''))
      }
    }
  } catch {
    // ignore when git history is unavailable
  }
  return bumps
}

function listAllCommits(cwd) {
  try {
    const out = runGit(
      ['log', '--reverse', '--format=%H%x1f%aI%x1f%s'],
      cwd
    )
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [hash = '', date = '', subject = ''] = line.split('\x1f')
        return { hash, date, subject: subject.trim() }
      })
      .filter((item) => item.hash && item.subject)
  } catch {
    return []
  }
}

function classifyCommit(subject) {
  const cleaned = subject
    .replace(/\s*\(v\d+(?:\.\d+)+\)\s*$/i, '')
    .trim()

  const conv = cleaned.match(/^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.+)$/i)
  if (!conv) {
    return { bucket: 'other', text: cleaned }
  }

  const type = conv[1].toLowerCase()
  const scope = conv[2]?.trim()
  const body = conv[3].trim()
  const text = scope ? `**${scope}**：${body}` : body

  if (type === 'feat') return { bucket: 'feat', text }
  if (type === 'fix') return { bucket: 'fix', text }
  if (['perf', 'refactor', 'style', 'ui', 'docs'].includes(type)) {
    return { bucket: 'improve', text }
  }
  return { bucket: 'other', text }
}

function formatVersionMarkdown(commits) {
  const groups = {
    feat: [],
    fix: [],
    improve: [],
    other: []
  }
  const seen = new Set()

  for (const commit of commits) {
    if (/^Merge\s/i.test(commit.subject)) continue
    const { bucket, text } = classifyCommit(commit.subject)
    if (!text || seen.has(text)) continue
    seen.add(text)
    groups[bucket].push(text)
  }

  const blocks = []
  for (const def of SECTION_DEFS) {
    const items = groups[def.key]
    if (!items.length) continue
    blocks.push(`### ${def.title}\n${items.map((item) => `- ${item}`).join('\n')}`)
  }

  if (!blocks.length) {
    return '常规版本维护与体验优化。'
  }
  return blocks.join('\n\n')
}

function compareSemverDesc(a, b) {
  const pa = a.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function generateChangelog(cwd = DEFAULT_ROOT) {
  const pkgPath = resolve(cwd, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const currentVersion = String(pkg.version || '1.0.0').replace(/^v/i, '')

  const bumps = parseVersionBumps(cwd)
  const commits = listAllCommits(cwd)

  if (!commits.length) {
    return [
      {
        version: currentVersion,
        title: `v${currentVersion}`,
        publishedAt: new Date().toISOString(),
        notes: '常规功能优化与问题修复。',
        url: `${REPO_URL}/releases`
      }
    ]
  }

  const byVersion = new Map()
  let pending = []

  const appendToVersion = (version, items) => {
    if (!items.length) return
    const existing = byVersion.get(version)
    if (existing) {
      existing.commits.push(...items)
      existing.publishedAt = items[items.length - 1].date || existing.publishedAt
    } else {
      byVersion.set(version, {
        version,
        commits: [...items],
        publishedAt: items[items.length - 1].date || ''
      })
    }
  }

  for (const commit of commits) {
    pending.push(commit)
    const bumpedVersion = bumps.get(commit.hash)
    if (bumpedVersion) {
      appendToVersion(bumpedVersion, pending)
      pending = []
    }
  }

  if (pending.length) {
    appendToVersion(currentVersion, pending)
  }

  const entries = Array.from(byVersion.values())
    .sort((a, b) => compareSemverDesc(a.version, b.version))
    .map((group) => ({
      version: group.version,
      title: `v${group.version}`,
      publishedAt: group.publishedAt,
      notes: formatVersionMarkdown(group.commits),
      url: `${REPO_URL}/releases`
    }))

  return entries
}

// CLI usage: node scripts/generate-changelog.mjs [outputJsonPath]
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const entries = generateChangelog(DEFAULT_ROOT)
  const outPath = process.argv[2]
  if (outPath) {
    writeFileSync(resolve(process.cwd(), outPath), JSON.stringify(entries, null, 2), 'utf8')
  } else {
    process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
  }
}

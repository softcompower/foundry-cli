const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')

const repo = 'softcompower/foundry-cli'
const name = '@' + repo
const registry = 'https://registry.npmjs.org/'
const stable = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/
const commit = /^(?!0{40}$)[0-9a-f]{40}$/
const sri = (data) => 'sha512-' + createHash('sha512').update(data).digest('base64')
const files = [
  'apps/cli/index.js',
  'apps/cli/host.js',
  'apps/cli/propose.js',
  'apps/cli/credentials.js',
  'apps/cli/ssh.js',
  'apps/cli/install.js',
  'apps/cli/onboarding.js',
  'apps/cli/github.js',
  'apps/cli/queue.js',
  'apps/cli/db.js',
  'apps/cli/db-init.js',
  'apps/cli/browser-login.js',
  'packages/core/db-plan-error.js',
  'packages/core/db-notices.js',
  'packages/core/db-project.js',
  'packages/core/db-protocol.js',
  'apps/cli/update.js',
  'packages/core/github-lock.js',
  'packages/core/heartbeat.js',
  'packages/core/queue.js',
  'packages/core/diagnostics.js',
  'packages/core/acceptance.js',
  'packages/core/build-info.js',
  'packages/core/channel.js',
  'packages/core/bootstrap.js',
  'packages/core/host-kit.js',
  'packages/core/runtime-bootstrap.js',
  'packages/core/cleanup.js',
  'apps/cli/cleanup.js',
  'apps/cli/cleanup-summary.js',
  'packages/core/cipher.js',
  'packages/core/credential-templates.js',
  'packages/core/proposal-coverage.js',
  'packages/core/release.js',
  'packages/core/skill-diff.js',
  'packages/core/skill-files.js',
  'packages/core/version.js',
]

function checkBytes(path, integrity) {
  const stat = lstatSync(path)
  assert(stat.isFile() && stat.size < 1024 * 1024)
  assert.equal(sri(readFileSync(path)), integrity)
}

// Only the unprivileged verification job runs the CLI. No job token or workflow environment reaches it.
function verify(path, version, integrity) {
  assert.match(version, stable)
  const archive = resolve(path)
  checkBytes(archive, integrity)
  const cwd = mkdtempSync(join(tmpdir(), 'cli-verify-'))
  const run = (cmd, ...args) =>
    execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: 'pipe',
      env: { PATH: process.env.PATH, HOME: cwd, npm_config_offline: 'true', CI: 'true' },
    }).trim()
  try {
    const list = run('tar', '-tzf', archive).split('\n')
    assert.deepEqual(list.sort(), ['package.json', 'README.md', ...files].map((p) => 'package/' + p).sort())
    assert(
      run('tar', '-tvzf', archive)
        .split('\n')
        .every((line) => line.startsWith('-')),
    )
    const content = run('tar', '-xzOf', archive)
    assert(
      !/BEGIN (?:[A-Z0-9 ]+ )?(?:PRIVATE|PUBLIC) KEY-----\s+[A-Za-z0-9+/]{24}|127\.0\.0\.1:\d+|softcompower\.(com|cn)|softcompower\/(?!foundry-cli\b)|(?:npm_|gh[pors]_|github_pat_)[a-z0-9_]{24}/i.test(
        content,
      ),
      'private configuration found',
    )
    assert(
      !/miudesk|macawake|askindoll|luapi|shopdesk|hagoot/i.test(content),
      'project-specific identifier found',
    )
    const manifest = JSON.parse(run('tar', '-xzOf', archive, 'package/package.json'))
    assert.deepEqual(manifest, {
      name,
      version,
      description: 'Toolkit Foundry local sync client',
      repository: { type: 'git', url: 'git+https://github.com/' + repo + '.git' },
      engines: { node: '>=24' },
      bin: { foundry: 'apps/cli/index.js' },
      scripts: { postinstall: 'node apps/cli/index.js setup --postinstall' },
      publishConfig: { access: 'public', registry },
      files,
    })
    const report = JSON.parse(
      run(
        'npm',
        'publish',
        archive,
        '--access=public',
        '--registry=' + registry,
        '--ignore-scripts',
        '--dry-run',
        '--json',
      ),
    )
    const dry = report[name] ?? report
    assert(dry.name === name && dry.version === version && dry.integrity === integrity)
    run(
      'npm',
      'install',
      '--offline',
      '--ignore-scripts',
      '--prefix',
      cwd,
      '--no-audit',
      '--no-fund',
      archive,
    )
    const bin = join(cwd, 'node_modules', name, 'apps/cli/index.js')
    assert.equal(run(process.execPath, bin, '--version'), version)
    assert.match(run(process.execPath, bin, 'db', '--help'), /db status/)
    assert.match(run(process.execPath, bin, 'db', 'onboard', '--help'), /foundry db onboard dev/)
    assert.match(run(process.execPath, bin, '--help'), /--browser.*whoami/)
    assert.equal(JSON.parse(run(process.execPath, bin, 'whoami')).state, 'signed-out')
    assert.match(run(process.execPath, bin, 'queue', '--help'), /queue status/)
    assert.match(run(process.execPath, bin, 'lock', '--help'), /lock connect/)
    assert.match(run(process.execPath, bin, 'acceptance', '--help'), /acceptance verify/)
    assert.match(run(process.execPath, bin, 'cleanup-scope', '--help'), /cleanup-scope .*--list.*--worktree.*--summary/)
    assert.match(run(process.execPath, bin, 'propose', '--help'), /propose list[\s\S]*propose show/)
    assert.match(run(process.execPath, bin, 'host', '--help'), /host ssh-check[\s\S]*host preflight/)
    assert.match(run(process.execPath, bin, '--help'), /update --check/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function request(event, env) {
  const { mode, ticket = '', sha, version, publisherSha, integrity } = event.inputs
  assert.equal(env.GITHUB_EVENT_NAME, 'workflow_dispatch')
  assert.equal(env.GITHUB_REPOSITORY, repo)
  assert.equal(env.GITHUB_REF, 'refs/heads/main')
  assert.equal(env.GITHUB_RUN_ATTEMPT, '1')
  assert.match(env.GITHUB_RUN_ID, /^[1-9]\d{0,18}$/)
  assert.match(sha, commit)
  assert.match(publisherSha, commit)
  assert.equal(env.GITHUB_SHA, publisherSha)
  assert.match(version, stable)
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
  assert(mode === 'verify' || mode === 'publish')
  if (mode === 'publish') assert.match(ticket, /^S\d{6,10}$/)
  return { mode, ticket, sha, version, publisherSha, integrity, runId: env.GITHUB_RUN_ID }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function fetchIdempotent(url, init) {
  const testDelay = process.env.FOUNDRY_TEST_RETRY_MS !== undefined ? Number(process.env.FOUNDRY_TEST_RETRY_MS) : undefined
  const delays = testDelay !== undefined ? [testDelay, testDelay] : [1500, 3500]
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, init)
      if ((res.status === 408 || res.status === 429 || res.status >= 500) && attempt < delays.length) {
        await res.body?.cancel().catch(() => {})
        await wait(delays[attempt])
        continue
      }
      return res
    } catch (error) {
      if (attempt >= delays.length) throw error
      await wait(delays[attempt])
    }
  }
}

async function approved(input) {
  assert.equal(input.mode, 'publish')
  const response = await fetchIdempotent('https://foundry.softcompower.com/api/cli-release/check', {
    method: 'POST',
    body: JSON.stringify(input),
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  })
  assert.equal(response.status, 204, 'Foundry did not authorize this run')
}

async function publishable(version) {
  const read = (v) =>
    fetchIdempotent(registry + name.replace('/', '%2f') + '/' + v, {
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    })
  const res = await read('latest')
  assert.equal(res.status, 200)
  const latest = await res.json()
  assert.equal(latest.name, name)
  assert.match(latest.version, stable)
  const before = latest.version.split('.').map(Number)
  const parts = version.split('.').map(Number)
  assert((parts[0] - before[0] || parts[1] - before[1] || parts[2] - before[2]) > 0)
  assert.equal((await read(version)).status, 404, 'npm version is already occupied')
}

async function main(step) {
  const input = request(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')), process.env)
  const path = resolve('packages/softcompower-foundry-cli-' + input.version + '.tgz')
  if (step === 'verify') {
    verify(path, input.version, input.integrity)
    if (input.mode === 'publish') {
      await approved(input)
      return
    }
  } else {
    assert.equal(step, 'publish')
    assert.equal(input.mode, 'publish')
    assert(process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    assert(!process.env.NODE_AUTH_TOKEN && !process.env.NPM_TOKEN)
    const [major, minor, patch] = execFileSync('npm', ['--version'], { encoding: 'utf8' })
      .trim()
      .split('.')
      .map(Number)
    assert(
      major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))),
      'npm OIDC support required',
    )
    checkBytes(path, input.integrity)
    await publishable(input.version)
    await approved(input)
    execFileSync(
      'npm',
      [
        'publish',
        path,
        '--registry=' + registry,
        '--access=public',
        '--tag=latest',
        '--ignore-scripts',
        '--provenance=false',
        '--userconfig=/dev/null',
      ],
      {
        cwd: process.env.RUNNER_TEMP,
        stdio: 'inherit',
        timeout: 120000,
      },
    )
  }
  writeFileSync('receipt.json', JSON.stringify({ ...input, verified: true }), { flag: 'wx' })
}

module.exports = { verify, request, approved, publishable, sri }
if (require.main === module)
  main(process.argv[2]).catch((error) => {
    const causeCode =
      error && typeof error === 'object' && error.cause && typeof error.cause === 'object'
        ? error.cause.code
        : undefined
    console.error('Release step failed:', error?.code || causeCode || error?.name || 'verification failed')
    process.exitCode = 1
  })

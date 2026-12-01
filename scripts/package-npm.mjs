import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmod, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const hash = value => createHash('sha256').update(value).digest('hex')
const forbidden = new Set(['.git', '.data', '.nesterai', 'node_modules', 'dist', '__pycache__', '.DS_Store', '.npmrc'])
function safePath(path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe distribution path')
  return path
}
function command(binary, argv, options = {}) {
  const result = spawnSync(binary, argv, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options })
  if (result.error || result.status !== 0) throw new Error(`${binary} ${argv.slice(0, 2).join(' ')} failed; inspect the local packaging environment`)
  return result.stdout.trim()
}
export function readPackageTarball(bytes) {
  const archive = gunzipSync(bytes)
  const entries = new Map()
  let offset = 0
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const field = (start, size) => header.subarray(start, start + size).toString('utf8').split('\0', 1)[0]
    const name = [field(345, 155), field(0, 100)].filter(Boolean).join('/')
    const size = Number.parseInt(field(124, 12).trim(), 8) || 0
    const mode = Number.parseInt(field(100, 8).trim(), 8)
    const type = field(156, 1) || '0'
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > archive.length) throw new Error('Malformed npm archive')
    if (type !== '0') throw new Error('npm archive contains a non-regular entry')
    safePath(name)
    if (entries.has(name)) throw new Error('npm archive contains duplicate paths')
    entries.set(name, { bytes: archive.subarray(offset + 512, offset + 512 + size), mode })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}
async function inventory(directory, prefix = '') {
  const files = []
  for (const name of (await readdir(join(directory, prefix))).sort()) {
    const path = prefix ? `${prefix}/${name}` : name
    const info = await lstat(join(directory, path))
    if (info.isSymbolicLink()) throw new Error(`Distribution cannot contain symbolic links: ${path}`)
    if (forbidden.has(name) || name.startsWith('.env') && !name.endsWith('.example') || name.endsWith('.tsbuildinfo')) throw new Error(`Distribution contains an excluded path: ${path}`)
    if (info.isDirectory()) files.push(...await inventory(directory, path))
    else if (info.isFile()) files.push(path)
    else throw new Error(`Distribution cannot contain special files: ${path}`)
  }
  return files
}
export async function verifyRuntime(directory) {
  const manifest = JSON.parse(await readFile(join(directory, 'release-manifest.json'), 'utf8'))
  if (typeof manifest.version !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.buildId) || !Array.isArray(manifest.files) || hash(JSON.stringify(manifest.files)) !== manifest.buildId) throw new Error('Invalid source manifest')
  const expected = new Set(['release-manifest.json'])
  for (const entry of manifest.files) {
    safePath(entry.path)
    if (expected.has(entry.path) || ![0o644, 0o755].includes(entry.mode)) throw new Error('Invalid source manifest inventory')
    expected.add(entry.path)
    const path = join(directory, entry.path), info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== entry.mode) throw new Error(`Source file mode mismatch: ${entry.path}`)
    const bytes = await readFile(path)
    if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) throw new Error(`Source file digest mismatch: ${entry.path}`)
  }
  const actual = await inventory(directory)
  if (actual.length !== expected.size || actual.some(path => !expected.has(path))) throw new Error('Source runtime differs from its manifest')
  return manifest
}
async function copyCliFile(source, stage, path) {
  safePath(path)
  if (path === 'package.json' || path === 'runtime' || path.startsWith('runtime/')) return
  if (/[?*\[\]{}]/.test(path)) throw new Error('CLI distribution files must name exact paths')
  const input = join(source, 'tools/cli', path), info = await lstat(input)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`CLI distribution input must be a regular file: ${path}`)
  const output = join(stage, path)
  await mkdir(dirname(output), { recursive: true })
  await writeFile(output, await readFile(input), { mode: info.mode & 0o111 ? 0o755 : 0o644 })
  await chmod(output, info.mode & 0o111 ? 0o755 : 0o644)
}
function npmReadme(name, version, repository) {
  return `# IntentPod\n\nYour self-hosted AI software factory.\n\nNesterAI coordinates approved project work, meeting follow-up and board updates. Managed Hermes runs Sarah for code implementation. Connect an existing project management MCP and communication providers from the dashboard.\n\nUse Node.js 22 or newer, Git and Docker with Compose. External provider accounts and credentials remain yours to configure.\n\nAfter this version is published, start guided setup directly:\n\n\`\`\`sh\nnpx --yes ${name}@${version}\n# Or install the same package globally:\nnpm install --global ${name}@${version}\nintentpod\n\`\`\`\n\nThe package includes the complete allowlisted runtime source and its SHA-256 manifest. The CLI copies it into a private, versioned directory under your installation configuration before setup installs dependencies and builds services. It does not modify an npm cache directory. There are no runtime npm dependencies or postinstall scripts in this package.\n\nFor the GitHub/source path, ${repository ? `clone [the public repository](${repository}) or obtain a verified source archive` : 'obtain the public repository or a verified source archive'}, then run:\n\n\`\`\`sh\n./install.sh\n# Or: npm start\n\`\`\`\n\nBoth paths deploy the same source version. Read the [human guide](runtime/README.md) or [agent guide](runtime/README.agents.md). See [testing and pilot acceptance](runtime/docs/TESTING.md), [self-hosting](runtime/docs/SELF-HOSTING.md), [distribution](runtime/docs/DISTRIBUTION.md), [MCP connections](runtime/docs/PROJECT-MANAGEMENT-CONNECTIONS.md) and [third-party notices](THIRD_PARTY_NOTICES.md). Attendee is separately licensed and installed; its source, private operational state, credentials and Git history are excluded.\n`
}
export async function packageNpm({ source = resolve('.'), output = resolve('.data/npm'), repository = process.env.NESTERAI_PACKAGE_REPOSITORY } = {}) {
  if(repository && !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('NESTERAI_PACKAGE_REPOSITORY must name the explicit public GitHub repository URL')
  source = resolve(source); output = resolve(output)
  const stage = join(output, 'package'), sourceOutput = join(output, 'source')
  await mkdir(output, { recursive: true })
  await mkdir(stage, { recursive: true })
  if ((await readdir(stage)).length) throw new Error('npm package staging directory must be empty')
  const sourceResult = JSON.parse(command(process.execPath, [join(source, 'scripts/package-release.mjs'), sourceOutput], { cwd: source }))
  const manifestPath = isAbsolute(sourceResult.manifest) ? sourceResult.manifest : resolve(source, sourceResult.manifest)
  const sanitizedSource = dirname(manifestPath)
  const manifest = await verifyRuntime(sanitizedSource)
  const cli = JSON.parse(await readFile(join(sanitizedSource, 'tools/cli/package.json'), 'utf8'))
  if (cli.name !== 'intentpod' || cli.version !== manifest.version || cli.private || !Array.isArray(cli.files) || cli.dependencies && Object.keys(cli.dependencies).length || cli.optionalDependencies && Object.keys(cli.optionalDependencies).length || cli.scripts?.postinstall) throw new Error('CLI package metadata must describe the single dependency-free public Pod package')
  if (!cli.bin?.intentpod || typeof cli.bin.intentpod !== 'string') throw new Error('IntentPod package must expose the intentpod command')
  const files = new Set(cli.files.filter(path => !['runtime','README.md','LICENSE','THIRD_PARTY_NOTICES.md'].includes(path) && !path.startsWith('runtime/')))
  for (const path of files) await copyCliFile(sanitizedSource, stage, path)
  for (const path of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) await writeFile(join(stage, path), await readFile(join(sanitizedSource, path)), { mode: 0o644 })
  await writeFile(join(stage, 'README.md'), npmReadme(cli.name, cli.version, repository), { mode: 0o644 })
  const pkg = { ...cli, ...(repository ? { repository: { type: 'git', url: `git+${repository}.git` }, homepage: `${repository}#readme`, bugs: { url: `${repository}/issues` } } : {}), nesteraiRuntime: { buildId: manifest.buildId, manifestSha256: hash(await readFile(join(sanitizedSource, 'release-manifest.json'))) }, files: [...new Set([...files, 'runtime', ...manifest.files.filter(entry=>entry.path.split('/').at(-1)==='.gitignore').map(entry=>`runtime/${entry.path}`), 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'])], scripts: undefined, dependencies: undefined, optionalDependencies: undefined, devDependencies: undefined, workspaces: undefined, publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' } }
  await writeFile(join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', { mode: 0o644 })
  await cp(sanitizedSource, join(stage, 'runtime'), { recursive: true, preserveTimestamps: true, dereference: false })
  await verifyRuntime(join(stage, 'runtime'))
  await inventory(stage)
  const npmEnvironment = { ...process.env, npm_config_cache: join(output, '.npm-cache'), npm_config_userconfig: join(output, '.unused-npmrc'), npm_config_globalconfig: join(output, '.unused-global-npmrc'), npm_config_registry: 'https://registry.npmjs.org/', npm_config_ignore_scripts: 'true', npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_workspaces: 'false' }
  for (const key of Object.keys(npmEnvironment)) if (/^(?:NPM_TOKEN|NODE_AUTH_TOKEN|NPM_CONFIG_.*TOKEN|npm_config_.*token)$/i.test(key)) delete npmEnvironment[key]
  const packed = JSON.parse(command('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', output], { cwd: stage, env: npmEnvironment }))
  if (!Array.isArray(packed) || packed.length !== 1 || typeof packed[0].filename !== 'string' || packed[0].filename.includes('/') || packed[0].filename.includes('\\')) throw new Error('npm pack returned an invalid artifact')
  const tarball = join(output, packed[0].filename), bytes = await readFile(tarball), entries = readPackageTarball(bytes)
  const stageFiles = await inventory(stage)
  if (entries.size !== stageFiles.length || stageFiles.some(path => !entries.has(`package/${path}`))) throw new Error(`npm pack omitted or added distribution files: missing ${stageFiles.filter(path=>!entries.has(`package/${path}`)).slice(0,20).join(', ')}, extra ${[...entries.keys()].filter(path=>!stageFiles.includes(path.slice('package/'.length))).slice(0,20).join(', ')}`)
  for (const path of stageFiles) if (!entries.get(`package/${path}`).bytes.equals(await readFile(join(stage, path)))) throw new Error(`Packed artifact changed a staged file: ${path}`)
  for (const entry of manifest.files) if (entries.get(`package/runtime/${entry.path}`)?.mode !== entry.mode) throw new Error(`npm pack changed a managed runtime file mode: ${entry.path}`)
  const dryRun = JSON.parse(command('npm', ['publish', '--dry-run', '--ignore-scripts', '--json'], { cwd: stage, env: npmEnvironment }))
  if (!dryRun || dryRun.name !== cli.name || dryRun.version !== cli.version) throw new Error('npm publish dry-run did not validate the staged Pod package')
  const checksum = hash(bytes)
  await writeFile(`${tarball}.sha256`, `${checksum}  ${packed[0].filename}\n`, { mode: 0o644 })
  const metadata = { packageName: cli.name, version: cli.version, buildId: manifest.buildId, packageDirectory: stage, runtimeDirectory: join(stage, 'runtime'), sourceArchive: isAbsolute(sourceResult.archive) ? sourceResult.archive : resolve(source, sourceResult.archive), tarball, sha256: checksum, bytes: bytes.length, files: entries.size, publishDryRun: true }
  await writeFile(join(output, 'npm-package.json'), JSON.stringify(metadata, null, 2) + '\n', { mode: 0o644 })
  return metadata
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  packageNpm({ output: resolve(process.argv[2] ?? '.data/npm') }).then(metadata => console.log(JSON.stringify(metadata, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1 })
}

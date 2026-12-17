import { describe, it, expect, beforeEach } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = join(dirname(fileURLToPath(import.meta.url)), '..')
const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`]).status === 0
const scripts = ['backup.sh', 'restore.sh', 'workdir-crypt.sh', 'launchd/install.sh', 'docker/entrypoint.sh']
const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))
const mode = (p: string) => statSync(p).mode & 0o777
const read = (p: string) => readFileSync(p, 'utf8')
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
// A clean environment so the caller's HUB_* / WORKDIR_* variables never leak into a test.
const base = () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', TMPDIR: process.env.TMPDIR ?? '/tmp' })
const run = (script: string, args: string[], env: Record<string, string>, input?: string) =>
  spawnSync('bash', [join(dir, script), ...args], { env: { ...base(), ...env }, encoding: 'utf8', input: input ?? '' })

function filesUnder(root: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, e.name)
    if (e.isDirectory()) out.push(...filesUnder(p)); else if (e.isFile()) out.push(p)
  }
  return out
}

function writeStub(d: string, name: string, body: string) {
  writeFileSync(join(d, name), `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(join(d, name), 0o755)
}

// Fake gocryptfs / fusermount3 / systemctl. gocryptfs logs its argv and the NUMBER of bytes it got on stdin,
// never the bytes; "mounting" appends a line to $WORKDIR_MOUNTS_FILE like /proc/self/mounts.
function stubs(): string {
  const d = tmp('hub-stubs-')
  writeStub(d, 'gocryptfs', `
pw="$(cat)"
echo "argv:$*" >> "$STUB_LOG"
echo "stdin_bytes:\${#pw}" >> "$STUB_LOG"
last="" prev=""
for a in "$@"; do prev="$last"; last="$a"; done
if [[ "$1" == "-init" ]]; then
  echo '{"Version":2}' > "$last/gocryptfs.conf"; : > "$last/gocryptfs.diriv"
  echo "Your master key is: STUB-MASTER-KEY"
  exit 0
fi
if [[ "\${STUB_GOCRYPTFS_FAIL:-0}" == 1 ]]; then echo "Password incorrect." >&2; exit 12; fi
echo "$prev $last fuse.gocryptfs rw,nosuid,nodev 0 0" >> "$WORKDIR_MOUNTS_FILE"`)
  writeStub(d, 'fusermount3', `
echo "fusermount3:$*" >> "$STUB_LOG"
[[ "$1" == "-u" ]] || exit 2
grep -v " $2 fuse" "$WORKDIR_MOUNTS_FILE" > "$WORKDIR_MOUNTS_FILE.new" || true
mv "$WORKDIR_MOUNTS_FILE.new" "$WORKDIR_MOUNTS_FILE"`)
  writeStub(d, 'systemctl', `
echo "systemctl:$*" >> "$STUB_LOG"
for a in "$@"; do
  case "$a" in
    cat) exit "\${STUB_UNIT_MISSING:-0}" ;;
    is-active) if [[ "\${STUB_ACTIVE:-0}" == 1 ]]; then echo active; exit 0; fi; echo inactive; exit 3 ;;
  esac
done
exit 0`)
  return d
}

describe('shell scripts', () => {
  it.each(scripts)('%s passes bash -n', (s) => {
    expect(() => execFileSync('bash', ['-n', join(dir, s)])).not.toThrow()
  })
  it.skipIf(!has('shellcheck'))('shellcheck finds no warnings', () => {
    const r = spawnSync('shellcheck', ['--severity=warning', ...scripts.map((s) => join(dir, s))], { encoding: 'utf8' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
  })
})

describe('workdir-crypt.sh (stubbed gocryptfs, rootless)', () => {
  const pw = 'correct horse battery staple'
  let t: string, env: Record<string, string>
  const log = () => (existsSync(env.STUB_LOG!) ? read(env.STUB_LOG!) : '')
  const wc = (args: string[], extra: Record<string, string> = {}, input?: string) => run('workdir-crypt.sh', args, { ...env, ...extra }, input)
  beforeEach(() => {
    t = tmp('hub-wc-')
    const s = stubs()
    writeFileSync(join(t, 'mounts'), 'proc /proc proc rw 0 0\n')
    env = {
      PATH: `${s}:${process.env.PATH}`, HOME: t, WORKDIR_ROOTLESS: '1', WORKDIR_CIPHER: join(t, 'crypt', 'work'),
      WORKDIR_MOUNT: join(t, 'work'), WORKDIR_MOUNTS_FILE: join(t, 'mounts'), STUB_LOG: join(t, 'stub.log'),
    }
  })

  it('status before init: not initialized, not mounted, exit 3', () => {
    const r = wc(['status'])
    expect(r.status).toBe(3)
    expect(r.stdout).toContain('NOT initialized')
    expect(r.stdout).toContain('NOT mounted')
  })

  it('init passes the password only on stdin and shows the master key', () => {
    const r = wc(['init'], {}, pw + '\n')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('STUB-MASTER-KEY') // gocryptfs output is not swallowed
    expect(log()).toContain(`argv:-init ${env.WORKDIR_CIPHER}`)
    expect(log()).toContain(`stdin_bytes:${pw.length}`)
    expect(existsSync(join(env.WORKDIR_CIPHER!, 'gocryptfs.conf'))).toBe(true)
    expect(mode(env.WORKDIR_CIPHER!)).toBe(0o700)
    for (const f of filesUnder(t)) expect(read(f), f).not.toContain(pw)
    expect(log()).not.toMatch(/-passfile|-extpass/)
    const again = wc(['init'], {}, pw + '\n')
    expect(again.status).toBe(1)
    expect(again.stderr).toContain('already initialized')
  })

  it('mount, status, idempotent mount, unmount (service started after, stopped before)', () => {
    expect(wc(['init'], {}, pw + '\n').status).toBe(0)
    const m = wc(['mount'], {}, pw + '\n')
    expect(m.status, m.stderr).toBe(0)
    expect(read(env.WORKDIR_MOUNTS_FILE!)).toContain(`${env.WORKDIR_CIPHER} ${env.WORKDIR_MOUNT} fuse.gocryptfs`)
    for (const d of ['home', 'projects', 'tmp']) expect(mode(join(env.WORKDIR_MOUNT!, d))).toBe(0o700)
    expect(log()).toContain('systemctl:--user cat agent-hub-machine.service')
    expect(log()).toContain('systemctl:--user start agent-hub-machine.service')
    expect(log()).not.toContain('-allow_other') // rootless mounts are private to the user
    for (const f of filesUnder(t)) expect(read(f), f).not.toContain(pw)

    const s = wc(['status'])
    expect(s.status).toBe(0)
    expect(s.stdout).toMatch(/mounted \(fuse\.gocryptfs from /)
    const q = wc(['status', '--quiet'])
    expect(q.status).toBe(0)
    expect(q.stdout).toBe('')

    const again = wc(['mount'])
    expect(again.status).toBe(0)
    expect(again.stdout).toContain('already mounted')
    expect(log().split('\n').filter((l) => l.startsWith('argv:') && !l.includes('-init'))).toHaveLength(1)

    const u = wc(['unmount'], { STUB_ACTIVE: '1' })
    expect(u.status, u.stderr).toBe(0)
    const l = log()
    expect(l).toContain('systemctl:--user stop agent-hub-machine.service')
    expect(l.indexOf('stop agent-hub-machine.service')).toBeLessThan(l.indexOf('fusermount3:-u'))
    expect(wc(['status', '--quiet']).status).toBe(3)
  })

  it('without the unit installed, mount does not try to start it', () => {
    expect(wc(['init'], {}, pw + '\n').status).toBe(0)
    expect(wc(['mount'], { STUB_UNIT_MISSING: '1' }, pw + '\n').status).toBe(0)
    expect(log()).not.toContain(' start ')
  })

  it('refuses to mount over files written to the plain disk while unmounted', () => {
    expect(wc(['init'], {}, pw + '\n').status).toBe(0)
    writeFileSync(join(env.WORKDIR_MOUNT!, 'leaked.txt'), 'plaintext')
    const m = wc(['mount'], {}, pw + '\n')
    expect(m.status).toBe(1)
    expect(m.stderr).toContain('NOT encrypted')
    expect(read(env.WORKDIR_MOUNTS_FILE!)).not.toContain('fuse.gocryptfs')
    expect(wc(['status']).stdout).toContain('WARNING')
  })

  it('a failed gocryptfs (wrong password) leaves nothing mounted', () => {
    expect(wc(['init'], {}, pw + '\n').status).toBe(0)
    const m = wc(['mount'], { STUB_GOCRYPTFS_FAIL: '1' }, 'wrong\n')
    expect(m.status).toBe(1)
    expect(m.stderr).toContain('wrong password')
    expect(wc(['status', '--quiet']).status).toBe(3)
  })

  it('treats a non-gocryptfs mount as not mounted and will not mount over it', () => {
    expect(wc(['init'], {}, pw + '\n').status).toBe(0)
    writeFileSync(env.WORKDIR_MOUNTS_FILE!, `tmpfs ${env.WORKDIR_MOUNT} tmpfs rw 0 0\n`)
    const s = wc(['status'])
    expect(s.status).toBe(3)
    expect(s.stdout).toContain('non-gocryptfs')
    expect(wc(['mount'], {}, pw + '\n').stderr).toContain('something else is mounted')
  })

  it('rejects bad layouts, unknown commands and missing root', () => {
    const inside = wc(['status'], { WORKDIR_CIPHER: join(t, 'work', 'c') })
    expect(inside.status).toBe(2)
    expect(inside.stderr).toContain('must not contain each other')
    expect(wc(['status'], { WORKDIR_MOUNT: 'relative' }).status).toBe(2)
    expect(wc(['frobnicate']).status).toBe(2)
    expect(wc(['mount', 'extra']).status).toBe(2)
    if (!isRoot) {
      const r = wc(['mount'], { WORKDIR_ROOTLESS: '0' })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('run as root')
    }
  })

  it.skipIf(has('gocryptfs'))('explains a missing gocryptfs', () => {
    const r = wc(['init'], { PATH: '/usr/bin:/bin' }, pw + '\n')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('apt install gocryptfs')
  })
})

describe.skipIf(!has('sqlite3'))('backup.sh + restore.sh', () => {
  let data: string, out: string, env: Record<string, string>
  const vault = { v: 1, kdf: { alg: 'argon2id', salt: 'c2FsdA==' }, wrappedByPassword: 'AAAA', wrappedByRecovery: 'BBBB', createdAt: '2026-11-26T03:00:00.000Z' }
  const bk = (extra: Record<string, string> = {}) => run('backup.sh', [], { ...env, ...extra })
  const archives = (kind = /^agent-hub-\d.*\.tar\.gz$/) => readdirSync(out).filter((f) => kind.test(f)).sort()
  const list = (archive: string) => execFileSync('tar', ['-tf', archive], { encoding: 'utf8' })
  const manifest = (archive: string) => {
    const member = list(archive).split('\n').find((l) => l.endsWith('/MANIFEST'))
    return execFileSync('tar', ['-xOzf', archive, member!], { encoding: 'utf8' })
  }
  beforeEach(() => {
    data = tmp('hub-data-')
    out = tmp('hub-bk-')
    const t = tmp('hub-env-')
    writeFileSync(join(t, 'mounts'), '')
    env = { HUB_DATA_DIR: data, BACKUP_DIR: out, WORKDIR_MOUNTS_FILE: join(t, 'mounts'), WORKDIR_MOUNT: join(t, 'plain-view') }
    execFileSync('sqlite3', [join(data, 'hub.db'),
      "PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT); INSERT INTO threads VALUES('t_1','enc:aGVsbG8=');"])
    mkdirSync(join(data, 'blobs', 'ab'), { recursive: true })
    writeFileSync(join(data, 'blobs', 'ab', 'abcdef'), 'blob-bytes')
    writeFileSync(join(data, 'vault.json'), JSON.stringify(vault, null, 2) + '\n', { mode: 0o600 })
    writeFileSync(join(data, 'auth-state.json'), '{"totp":true,"passkeys":2}\n')
    writeFileSync(join(data, 'push.json'), '{"v":1,"subscriptions":[]}\n', { mode: 0o600 })
  })

  it('round-trips DB, blobs and vault.json, moving the old ones aside', () => {
    const b = bk()
    expect(b.status, b.stderr).toBe(0)
    const [a] = archives()
    expect(a).toBeDefined()
    const arc = join(out, a!)
    expect(mode(arc)).toBe(0o600)
    expect(list(arc)).toMatch(/\/hub\.db\n/)
    expect(list(arc)).toMatch(/\/vault\.json\n/)
    expect(list(arc)).toMatch(/\/blobs\/ab\/abcdef\n/)
    expect(list(arc)).toMatch(/\/auth-state\.json\n/)
    expect(list(arc)).toMatch(/\/push\.json\n/)
    const m = manifest(arc)
    for (const line of ['format=2', 'db=hub.db', 'vault=present', 'vault_created=2026-11-26T03:00:00.000Z', 'workdir=none']) expect(m).toContain(line)

    execFileSync('sqlite3', [join(data, 'hub.db'), "UPDATE threads SET title='changed';"])
    writeFileSync(join(data, 'blobs', 'ab', 'abcdef'), 'corrupted')
    writeFileSync(join(data, 'vault.json'), '{"other":"vault"}\n')
    writeFileSync(join(data, 'auth-state.json'), '{"totp":false,"passkeys":0}\n')

    const r = run('restore.sh', [arc, '--force'], { HUB_DATA_DIR: data })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('LOCKED')
    expect(execFileSync('sqlite3', [join(data, 'hub.db'), 'SELECT title FROM threads;'], { encoding: 'utf8' }).trim()).toBe('enc:aGVsbG8=')
    expect(read(join(data, 'blobs', 'ab', 'abcdef'))).toBe('blob-bytes')
    expect(JSON.parse(read(join(data, 'vault.json')))).toEqual(vault)
    expect(mode(join(data, 'vault.json'))).toBe(0o600)
    expect(mode(join(data, 'hub.db'))).toBe(0o600)
    const aside = readdirSync(data).find((f) => f.startsWith('pre-restore-'))
    expect(aside).toBeDefined()
    expect(read(join(data, aside!, 'vault.json'))).toContain('other')
    expect(existsSync(join(data, aside!, 'hub.db'))).toBe(true)
    expect(JSON.parse(read(join(data, 'auth-state.json')))).toEqual({ totp: true, passkeys: 2 })
    expect(read(join(data, aside!, 'auth-state.json'))).toContain('"totp":false')
    expect(read(join(data, 'push.json'))).toContain('"v":1')
    expect(mode(join(data, 'push.json'))).toBe(0o600)
  })

  it('rotates to BACKUP_KEEP archives by stamp', () => {
    for (const s of ['20261124T033000Z', '20261125T033000Z', '20261126T033000Z']) {
      const b = bk({ BACKUP_KEEP: '2', BACKUP_STAMP: s })
      expect(b.status, b.stderr).toBe(0)
    }
    expect(archives()).toEqual(['agent-hub-20261125T033000Z.tar.gz', 'agent-hub-20261126T033000Z.tar.gz'])
  })

  it('dry-run reports uploads without running rclone/restic', () => {
    const b = bk({ RCLONE_REMOTE: 'x:y', RESTIC_REPOSITORY: '/nope', BACKUP_DRY_RUN: '1' })
    expect(b.status, b.stderr).toBe(0)
    expect(b.stdout).toContain('would rclone copy')
    expect(b.stdout).toContain('would restic backup')
  })

  it('fails cleanly without a database', () => {
    const b = bk({ HUB_DATA_DIR: tmp('hub-empty-') })
    expect(b.status).not.toBe(0)
    expect(b.stderr).toContain('no database')
  })

  it('refuses a DB without vault.json unless told it predates encryption', () => {
    rmSync(join(data, 'vault.json'))
    const b = bk()
    expect(b.status).toBe(1)
    expect(b.stderr).toContain('vault.json')
    expect(archives()).toHaveLength(0)
    const ok = bk({ BACKUP_ALLOW_NO_VAULT: '1' })
    expect(ok.status, ok.stderr).toBe(0)
    expect(manifest(join(out, archives()[0]!))).toContain('vault=absent')
  })

  it('never reads a gocryptfs plaintext view', () => {
    // data dir inside WORKDIR_MOUNT
    const byPath = bk({ WORKDIR_MOUNT: dirname(data) })
    expect(byPath.status).toBe(1)
    expect(byPath.stderr).toContain('plaintext view')
    // data dir inside a mounted fuse.gocryptfs filesystem
    writeFileSync(env.WORKDIR_MOUNTS_FILE!, `/srv/crypt ${dirname(data)} fuse.gocryptfs rw 0 0\n`)
    const byMount = bk()
    expect(byMount.status).toBe(1)
    expect(byMount.stderr).toContain('plaintext view')
    expect(archives()).toHaveLength(0)
  })

  describe('work-folder ciphertext (WORKDIR_CIPHER_DIR)', () => {
    let cipher: string
    beforeEach(() => {
      cipher = join(tmp('hub-crypt-'), 'work')
      mkdirSync(join(cipher, 'Yx9fQ2'), { recursive: true })
      writeFileSync(join(cipher, 'gocryptfs.conf'), '{"Version":2}\n')
      writeFileSync(join(cipher, 'gocryptfs.diriv'), 'iv')
      writeFileSync(join(cipher, 'Yx9fQ2', 'q8Zr0w'), 'ciphertext-bytes')
    })

    it('archives the cipher dir separately, rotated on its own', () => {
      for (const s of ['20261124T033000Z', '20261125T033000Z', '20261126T033000Z']) {
        const b = bk({ WORKDIR_CIPHER_DIR: cipher, BACKUP_KEEP: '2', BACKUP_STAMP: s })
        expect(b.status, b.stderr).toBe(0)
      }
      expect(archives()).toHaveLength(2)
      const wd = archives(/^agent-hub-workdir-\d.*\.tar$/)
      expect(wd).toEqual(['agent-hub-workdir-20261125T033000Z.tar', 'agent-hub-workdir-20261126T033000Z.tar'])
      const w = join(out, wd[1]!)
      expect(mode(w)).toBe(0o600)
      expect(list(w)).toContain('work/gocryptfs.conf')
      expect(list(w)).toContain('work/Yx9fQ2/q8Zr0w')
      const main = join(out, archives()[1]!)
      expect(list(main)).not.toContain('gocryptfs')
      expect(manifest(main)).toContain('workdir=agent-hub-workdir-20261126T033000Z.tar')
    })

    it('with restic, the cipher dir goes to restic instead of a local tar', () => {
      const b = bk({ WORKDIR_CIPHER_DIR: cipher, RESTIC_REPOSITORY: '/nope', BACKUP_DRY_RUN: '1' })
      expect(b.status, b.stderr).toBe(0)
      expect(b.stdout).toContain(`would restic backup ${cipher}`)
      expect(archives(/^agent-hub-workdir-/)).toHaveLength(0)
    })

    it('refuses anything that is not plainly ciphertext', () => {
      const plain = tmp('hub-plain-')
      writeFileSync(join(plain, 'notes.md'), 'secret plans')
      const noConf = bk({ WORKDIR_CIPHER_DIR: plain })
      expect(noConf.status).toBe(1)
      expect(noConf.stderr).toContain('no gocryptfs.conf')
      // the plaintext view is mounted on the given path
      writeFileSync(env.WORKDIR_MOUNTS_FILE!, `/elsewhere ${cipher} fuse.gocryptfs rw 0 0\n`)
      expect(bk({ WORKDIR_CIPHER_DIR: cipher }).stderr).toContain('plaintext view')
      // the plaintext view lies inside the given path
      writeFileSync(env.WORKDIR_MOUNTS_FILE!, '')
      const contains = bk({ WORKDIR_CIPHER_DIR: cipher, WORKDIR_MOUNT: join(cipher, 'Yx9fQ2') })
      expect(contains.status).toBe(1)
      expect(contains.stderr).toContain('plaintext view')
      const link = join(tmp('hub-link-'), 'w')
      symlinkSync(cipher, link)
      expect(bk({ WORKDIR_CIPHER_DIR: link }).stderr).toContain('symlink')
    })
  })

  it('restore refuses an archive without vault.json unless --allow-no-vault', () => {
    const w = tmp('hub-novault-')
    const name = 'agent-hub-20200101T000000Z'
    mkdirSync(join(w, name, 'blobs'), { recursive: true })
    execFileSync('cp', [join(data, 'hub.db'), join(w, name, 'hub.sqlite')])
    writeFileSync(join(w, name, 'MANIFEST'), 'created=20200101T000000Z\n') // legacy: no db= line, hub.sqlite
    const arc = join(w, 'legacy.tar.gz')
    execFileSync('tar', ['-C', w, '-czf', arc, name])
    const r = run('restore.sh', [arc, '--force'], { HUB_DATA_DIR: data })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('vault.json')
    const ok = run('restore.sh', [arc, '--force', '--allow-no-vault'], { HUB_DATA_DIR: data })
    expect(ok.status, ok.stderr).toBe(0)
    expect(existsSync(join(data, 'hub.sqlite'))).toBe(true)
    // the encrypted DB and its vault went aside together; nothing half-matching is left behind
    expect(existsSync(join(data, 'hub.db'))).toBe(false)
    expect(existsSync(join(data, 'vault.json'))).toBe(false)
  })

  it('restore rejects an archive without a DB, and one with links', () => {
    const w = tmp('hub-bad-')
    mkdirSync(join(w, 'agent-hub-x'))
    writeFileSync(join(w, 'agent-hub-x', 'MANIFEST'), 'x')
    const arc = join(w, 'bad.tar.gz')
    execFileSync('tar', ['-C', w, '-czf', arc, 'agent-hub-x'])
    expect(run('restore.sh', [arc], { HUB_DATA_DIR: data }).status).not.toBe(0)
    symlinkSync('/etc', join(w, 'agent-hub-x', 'blobs'))
    const arc2 = join(w, 'link.tar.gz')
    execFileSync('tar', ['-C', w, '-czf', arc2, 'agent-hub-x'])
    const r = run('restore.sh', [arc2, '--force'], { HUB_DATA_DIR: data })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('links')
  })
})

describe('entrypoint', () => {
  const ep = (args: string[], env: Record<string, string>) =>
    spawnSync('bash', [join(dir, 'docker/entrypoint.sh'), ...args], { env: { ...base(), HUB_ENTRYPOINT_PRINT_ENV: '1', ...env }, encoding: 'utf8' })

  it('hub: DB on the data volume, origin from HUB_PUBLIC_URL, old tokens dropped, runs apps/server', () => {
    const data = tmp('hub-ep-')
    chmodSync(data, 0o755)
    const r = ep(['hub'], { HUB_DATA_DIR: data, HUB_PUBLIC_URL: 'https://hub.test/some/path', HUB_OWNER_TOKEN: 'sekret-owner', HUB_MACHINE_TOKENS: 'm_mac:sekret-m' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`HUB_DB=${data}/hub.db`)
    expect(r.stdout).toContain('HUB_ORIGIN=https://hub.test\n')
    expect(r.stdout).toMatch(/^exec=node (--import tsx )?apps\/server\/(src|dist)\/main\.(ts|js) /m)
    expect(r.stdout).not.toContain('sekret')
    expect(r.stderr).toContain('ignoring HUB_OWNER_TOKEN')
    expect(r.stderr).toContain('ignoring HUB_MACHINE_TOKENS')
    expect(existsSync(join(data, 'blobs'))).toBe(true)
    expect(mode(data)).toBe(0o700)
  })

  it('hub: explicit HUB_DB and HUB_ORIGIN win; a non-https origin warns', () => {
    const data = tmp('hub-ep-')
    const r = ep(['hub'], { HUB_DATA_DIR: data, HUB_DB: join(data, 'x.db'), HUB_ORIGIN: 'http://hub.test', HUB_PUBLIC_URL: 'https://other.test' })
    expect(r.stdout).toContain(`HUB_DB=${join(data, 'x.db')}`)
    expect(r.stdout).toContain('HUB_ORIGIN=http://hub.test\n')
    expect(r.stderr).toContain('not https')
    expect(ep(['hub'], { HUB_DATA_DIR: data, HUB_ORIGIN: 'http://localhost:8787' }).stderr).not.toContain('not https')
  })

  it('hubd: not paired -> exit 2 with the pairing hint; old machine tokens are ignored', () => {
    const home = tmp('hub-cfg-')
    const r = ep(['hubd'], { HOME: home, HUB_MACHINE_TOKEN: 'old' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('hubd pair')
    expect(r.stderr).toContain('ignoring HUB_MACHINE_TOKEN')
  })

  it('hubd: runs with daemon.json and forces it to 0600', () => {
    const cfgDir = tmp('hub-cfg-')
    writeFileSync(join(cfgDir, 'daemon.json'), '{"hubUrl":"https://hub.test","token":"k"}', { mode: 0o644 })
    const r = ep(['hubd', 'run'], { HOME: cfgDir, AGENT_HUB_CONFIG_DIR: cfgDir })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`config=${cfgDir}/daemon.json`)
    expect(r.stdout).toMatch(/exec=node (--import tsx )?apps\/cli\/\S+ run --config \S+daemon\.json/)
    expect(mode(join(cfgDir, 'daemon.json'))).toBe(0o600)
  })

  it('hubd: waits for the encrypted work folder (HUB_REQUIRE_WORKDIR)', () => {
    const t = tmp('hub-wd-')
    mkdirSync(join(t, 'work'))
    writeFileSync(join(t, 'mounts'), '')
    writeFileSync(join(t, 'daemon.json'), '{}')
    const env = { HOME: join(t, 'work', 'home'), AGENT_HUB_CONFIG_DIR: t, HUB_REQUIRE_WORKDIR: join(t, 'work'), WORKDIR_MOUNTS_FILE: join(t, 'mounts'), HUBD_WAIT_TIMEOUT: '1' }
    const notMounted = ep(['hubd'], env)
    expect(notMounted.status).toBe(3)
    expect(notMounted.stderr).toContain('not mounted')
    writeFileSync(join(t, 'mounts'), `/srv/crypt ${join(t, 'work')} fuse.gocryptfs rw 0 0\n`)
    const mounted = ep(['hubd'], env)
    expect(mounted.status, mounted.stderr).toBe(0)
    expect(existsSync(join(t, 'work', 'home'))).toBe(true) // HOME inside the mount is created
  })

  it('hubd: HUBD_WAIT_FOR_PAIRING waits for daemon.json to appear', async () => {
    const cfgDir = tmp('hub-cfg-')
    const p = spawn('bash', [join(dir, 'docker/entrypoint.sh'), 'hubd'], {
      env: { ...base(), HUB_ENTRYPOINT_PRINT_ENV: '1', HOME: cfgDir, AGENT_HUB_CONFIG_DIR: cfgDir, HUBD_WAIT_FOR_PAIRING: '1', HUBD_WAIT_TIMEOUT: '10' },
    })
    let stdout = ''
    p.stdout.on('data', (b) => (stdout += b))
    setTimeout(() => writeFileSync(join(cfgDir, 'daemon.json'), '{}'), 500)
    const code = await new Promise<number | null>((res) => p.on('close', res))
    expect(code).toBe(0)
    expect(stdout).toContain('config=')
    const gaveUp = ep(['hubd'], { HOME: cfgDir, AGENT_HUB_CONFIG_DIR: tmp('hub-cfg-'), HUBD_WAIT_FOR_PAIRING: '1', HUBD_WAIT_TIMEOUT: '1' })
    expect(gaveUp.status).toBe(2)
  })

  it('hubd pair: builds `pair <code> --hub --config` from HUB_URL and validates the code', () => {
    const home = tmp('hub-cfg-')
    const r = ep(['hubd', 'pair', '123456', '--name', 'hub'], { HOME: home, HUB_URL: 'wss://hub.test' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain(`pair 123456 --hub https://hub.test --config ${home}/.config/agent-hub/daemon.json --name hub`)
    const own = ep(['hubd', 'pair', '123456', '--hub', 'https://x.test'], { HOME: home })
    expect(own.stdout).not.toContain('--hub https://hub.test')
    expect(ep(['hubd', 'pair', '123456'], { HOME: home }).status).toBe(2) // no hub URL
    expect(ep(['hubd', 'pair', '12345'], { HOME: home, HUB_URL: 'https://hub.test' }).status).toBe(2)
  })

  it('hubd pair: runs the CLI with the code as argument and on stdin, then locks daemon.json to 0600', () => {
    const app = tmp('hub-app-')
    mkdirSync(join(app, 'apps', 'cli', 'bin'), { recursive: true })
    // fake hubd: records argv + stdin, writes daemon.json world-readable like a careless implementation would
    writeFileSync(join(app, 'apps', 'cli', 'bin', 'hubd.js'), `
const fs = require('fs'); const a = process.argv.slice(2); const cfg = a[a.indexOf('--config') + 1]
fs.writeFileSync(process.env.REC, JSON.stringify({ argv: a, stdin: fs.readFileSync(0, 'utf8') }))
fs.writeFileSync(cfg, '{"hubUrl":"https://hub.test","token":"k"}', { mode: 0o644 }); fs.chmodSync(cfg, 0o644)`)
    const home = tmp('hub-cfg-')
    const rec = join(home, 'rec.json')
    const r = spawnSync('bash', [join(dir, 'docker/entrypoint.sh'), 'hubd', 'pair', '654321'], {
      env: { ...base(), HOME: home, HUB_APP_DIR: app, HUB_URL: 'https://hub.test', REC: rec }, encoding: 'utf8',
    })
    expect(r.status, r.stderr).toBe(0)
    const got = JSON.parse(read(rec))
    expect(got.argv).toEqual(['pair', '654321', '--hub', 'https://hub.test', '--config', `${home}/.config/agent-hub/daemon.json`])
    expect(got.stdin).toBe('654321\n')
    expect(mode(join(home, '.config', 'agent-hub', 'daemon.json'))).toBe(0o600)
    expect(mode(join(home, '.config', 'agent-hub'))).toBe(0o700)
  })
})

describe('launchd installer', () => {
  const inst = (args: string[], env: Record<string, string> = {}) => run('launchd/install.sh', args, env)

  it('--dry-run fills every placeholder and yields a valid plist with Umask 077', () => {
    const r = inst(['--url', 'https://hub.test', '--pair', '123456', '--bin', '/usr/local/bin/hubd', '--dry-run'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toMatch(/__[A-Z_]+__/)
    expect(r.stdout).toContain('/.config/agent-hub/daemon.json')
    expect(r.stdout).toContain('<string>run</string>')
    expect(r.stdout).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/)
    expect(r.stderr).toContain('would run: /usr/local/bin/hubd pair <code> --hub https://hub.test')
    expect(r.stderr).not.toContain('123456')
    if (has('plutil')) {
      const f = join(tmp('plist-'), 'x.plist')
      writeFileSync(f, r.stdout)
      expect(spawnSync('plutil', ['-lint', f]).status).toBe(0)
    }
  })

  it('rejects bad codes, plain-http hubs and the removed token options', () => {
    expect(inst(['--url', 'https://h', '--pair', '12345', '--bin', '/x', '--dry-run']).status).toBe(2)
    expect(inst(['--url', 'http://hub.example.com', '--bin', '/x', '--dry-run']).status).toBe(2)
    expect(inst(['--url', 'http://localhost:8787', '--bin', '/x', '--dry-run']).status).toBe(0)
    const tok = inst(['--url', 'https://h', '--token-file', 't', '--bin', '/x', '--dry-run'])
    expect(tok.status).toBe(2)
    expect(tok.stderr).toContain('pair')
    expect(inst(['--url', 'https://h', '--machine', 'm_mac', '--bin', '/x', '--dry-run']).status).toBe(2)
  })

  it('pairs with the code, forces daemon.json to 0600 and writes the plist (--no-load)', () => {
    const home = tmp('hub-home-')
    const s = tmp('hub-stubs-')
    const rec = join(home, 'rec')
    writeStub(s, 'hubd', `
printf '%s\\n' "$*" > "$REC"; cat >> "$REC"
cfg=""; prev=""; for a in "$@"; do [[ "$prev" == --config ]] && cfg="$a"; prev="$a"; done
mkdir -p "$(dirname "$cfg")"; echo '{"hubUrl":"https://hub.test","token":"k"}' > "$cfg"; chmod 644 "$cfg"`)
    writeStub(s, 'launchctl', 'echo "launchctl must not run in tests" >&2; exit 99')
    const env = { HOME: home, PATH: `${s}:${process.env.PATH}`, REC: rec }
    const r = inst(['--url', 'wss://hub.test', '--pair', '123456', '--name', 'mac', '--bin', join(s, 'hubd'), '--no-load'], env)
    expect(r.status, r.stderr).toBe(0)
    const cfg = join(home, '.config', 'agent-hub', 'daemon.json')
    expect(read(rec)).toBe(`pair 123456 --hub https://hub.test --config ${cfg} --name mac\n123456\n`)
    expect(mode(cfg)).toBe(0o600)
    expect(mode(join(home, '.config', 'agent-hub'))).toBe(0o700)
    expect(read(join(home, 'Library', 'LaunchAgents', 'com.agenthub.hubd.plist'))).toContain(`<string>${join(s, 'hubd')}</string>`)
    // re-install without a code reuses daemon.json; without one at all it refuses
    expect(inst(['--url', 'https://hub.test', '--bin', join(s, 'hubd'), '--no-load'], env).status).toBe(0)
    const fresh = inst(['--url', 'https://hub.test', '--bin', join(s, 'hubd'), '--no-load'], { ...env, HOME: tmp('hub-home-') })
    expect(fresh.status).toBe(1)
    expect(fresh.stderr).toContain('not paired')
  })
})

describe('service templates and compose', () => {
  const unit = (u: string) => read(join(dir, 'systemd', u))

  it('systemd units have the required sections', () => {
    for (const u of ['hubd.service', 'agent-hub.service', 'agent-hub-backup.service', 'agent-hub-machine.service']) {
      const s = unit(u)
      expect(s).toContain('[Unit]')
      expect(s).toContain('[Service]')
      expect(s).toMatch(/^ExecStart=/m)
      expect(s, u).not.toMatch(/HUB_(OWNER|USER|ADMIN|MACHINE)_TOKEN/)
    }
    expect(unit('agent-hub-backup.timer')).toContain('OnCalendar=')
  })

  it('hubd.service: daemon.json from `hubd pair`, private files, skipped until paired', () => {
    const s = unit('hubd.service')
    expect(s).toMatch(/^ExecStart=.*hubd run --config \S+daemon\.json/m)
    expect(s).toContain('hubd pair 123456 --hub https://')
    expect(s).toMatch(/^UMask=0077$/m)
    expect(s).toMatch(/^ConditionPathExists=%h\/\.config\/agent-hub\/daemon\.json$/m)
  })

  it('agent-hub-machine.service: runs m_hub only on a live gocryptfs mount, HOME and TMPDIR inside it', () => {
    const s = unit('agent-hub-machine.service')
    expect(s).toMatch(/^User=m_hub$/m)
    expect(s).toMatch(/^ExecCondition=\/opt\/agent-hub\/deploy\/workdir-crypt\.sh status --quiet$/m)
    expect(s).toMatch(/^Environment=HOME=\/srv\/agent-hub\/work\/home$/m)
    expect(s).toMatch(/^Environment=TMPDIR=\/srv\/agent-hub\/work\/tmp$/m)
    expect(s).toMatch(/^ExecStart=\/opt\/agent-hub\/deploy\/docker\/entrypoint\.sh hubd run$/m)
    expect(s).toMatch(/^UMask=0077$/m)
    expect(s).toContain('--name hub') // the hub derives m_<name>: this machine must become m_hub
    // workdir-crypt.sh starts/stops this unit by default
    expect(read(join(dir, 'workdir-crypt.sh'))).toContain('WORKDIR_SERVICE-agent-hub-machine.service')
  })

  it('agent-hub.service: no tokens, data private, HUB_ORIGIN documented', () => {
    const s = unit('agent-hub.service')
    expect(s).toContain('HUB_DB=/var/lib/agent-hub/hub.db')
    expect(s).toMatch(/^StateDirectoryMode=0700$/m)
    expect(s).toMatch(/^LimitCORE=0$/m)
    expect(s).toContain('HUB_ORIGIN=https://')
    expect(s).toMatch(/^Environment=HUB_TRUST_PROXY=1$/m)
  })

  it('compose: no tokens, HUB_ORIGIN, loopback port, m_hub on the host-mounted encrypted folder', () => {
    const c = read(join(dir, 'docker-compose.yml'))
    expect(c).not.toMatch(/TOKEN/)
    for (const s of ['  hub:', '  caddy:', '  machine:', 'profiles: ["machine"]', 'hub-data:/data', 'HUB_DATA_DIR: /data',
      'HUB_ORIGIN: ${HUB_ORIGIN:-https://${HUB_DOMAIN}}', 'HUB_TRUST_PROXY: "1"', '"127.0.0.1:8787:8787"', 'SETUP_ALLOW_IPS: ${SETUP_ALLOW_IPS:-127.0.0.1/32}',
      'propagation: rslave', 'HUB_REQUIRE_WORKDIR: /srv/agent-hub/work', 'HOME: /srv/agent-hub/work/home', 'TMPDIR: /srv/agent-hub/work/tmp',
      'HUBD_WAIT_FOR_PAIRING: "1"', 'HUB_URL: http://hub:8787']) expect(c).toContain(s)
    // the m_hub home and work are no longer plaintext named volumes
    expect(c).not.toMatch(/machine-(home|work)/)
    const env = read(join(dir, '.env.example'))
    expect(env).not.toMatch(/TOKEN/)
    expect(env).toMatch(/^HUB_ORIGIN=/m)
    expect(env).toMatch(/^SETUP_ALLOW_IPS=/m)
    const ignore = read(join(dir, 'Dockerfile.dockerignore'))
    for (const s of ['**/node_modules', '**/.env', '**/vault.json']) expect(ignore).toContain(s)
  })

  it('Caddyfile proxies the hub and refuses first-run setup from the public side', () => {
    const caddy = read(join(dir, 'Caddyfile'))
    expect(caddy).toContain('{$HUB_DOMAIN}')
    expect(caddy).toContain('reverse_proxy hub:8787')
    expect(caddy).toMatch(/@setup \{\s*path \/api\/auth\/setup \/api\/auth\/setup\/\*\s*not remote_ip \{\$SETUP_ALLOW_IPS:127\.0\.0\.1\/32\}\s*\}/)
    expect(caddy).toMatch(/^\s*respond @setup ".*" 403$/m)
  })

  it.skipIf(spawnSync('docker', ['compose', 'version']).status !== 0)('docker compose config validates', () => {
    const r = spawnSync('docker', ['compose', '-f', join(dir, 'docker-compose.yml'), '--profile', 'machine', 'config', '-q'],
      { env: { ...process.env, HUB_DOMAIN: 'hub.test', ACME_EMAIL: 'a@b.test' }, encoding: 'utf8', cwd: dir })
    // env_file .env may be missing in CI; accept only that specific failure
    if (r.status !== 0) expect(r.stderr).toMatch(/\.env/)
  })

  it('Dockerfile and Windows installer have the round-4 parts', () => {
    const df = read(join(dir, 'Dockerfile'))
    expect(df).toContain('FROM node:${NODE_VERSION}-slim')
    expect(df).toContain('AS machine')
    expect(df).toContain('HUB_DB=/data/hub.db')
    expect(df).not.toMatch(/HUB_MACHINE_ID=/)
    expect(df.slice(df.indexOf('AS machine'))).toContain('HEALTHCHECK NONE')
    expect(existsSync(join(dir, 'docker', 'entrypoint.sh'))).toBe(true)
    const ps = read(join(dir, 'windows', 'install.ps1'))
    expect(ps).toContain('Register-ScheduledTask')
    expect(ps).toContain('[string]$PairCode')
    expect(ps).toMatch(/\$pairArgs = @\('pair', \$PairCode, '--hub', \$HubUrl, '--config', \$daemonCfg\)/)
    expect(ps).toContain('icacls')
  })
})

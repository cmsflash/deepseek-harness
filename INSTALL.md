# Install the DeepSeek Harness fork

Give this guide to a coding agent on macOS or Linux. It sets up [the `zhuoran` branch](https://github.com/cmsflash/deepseek-harness/tree/zhuoran), seven Web plugins, seven skills and an eighth plugin for Creator Micro owners. The [fork overview](README.md#what-this-fork-adds) describes the UI. A full install needs the portable companion sources below; the fork alone does not contain them.

## Prepare the installation

Use Git, Node `^24.22.3 || >=26.13.1`, the checkout's pinned pnpm 11, Python 3.10+, `lsof` and the native build tools described in [development](docs/development.md). Use `~/dsh-fork` as the install root. Reserve `deepseek-harness/`, `plugins/` and `skills/` beneath it. Never build over a running checkout. On updates, preserve the service's port, home and local changes; stage a clean replacement if the branch has been rebased. Do not reset a user's checkout.

Use a fresh `DSH_HOME` such as `~/.dsh-fork` and export its absolute path for every profile command and the service. Never point two servers at the same home. Choose a free loopback port (try 3080); check the actual listener before starting. Do not stop another process. Keep files private with `umask 077`. Skills in `~/.agents/skills` are shared across installations, even with separate DSH homes. Confirm before adding links there.

Obtain the reviewed **portable companion** from the maintainer: `skills/decisions-md-skill`, `skills/work-memory-skill`, `skills/dev-servers-skill` and `plugins/dsh-creator-micro`. Place these source directories under the install root, not personal checkouts or a copy of someone else's home. No hardware is needed to install the skills. If any source is missing, identify it before proceeding; do not guess private URLs. Offer a partial install and explicitly list omissions. Skip Decisions and Creator Micro without `decisions-md`; skip Creator Micro unless the owner opts in with compatible hardware.

From a new install root:

```sh
mkdir -p plugins skills
git clone --branch zhuoran https://github.com/cmsflash/deepseek-harness.git deepseek-harness
(cd deepseek-harness && CI=true pnpm install --frozen-lockfile && pnpm run build)
```

Wait for the complete build before installing bundles. For each GitHub source below, clone `https://github.com/OWNER/REPO.git` into the indicated directory and check out the listed revision detached. On reruns, verify the remote and revision, reuse matching sources and stop on unexpected local changes. Keep these directories in place: the profile links to them.

## Install the skills

| Skill | Source under `skills/` | GitHub source and revision |
|---|---|---|
| `deepseek-harness-thread-management` | `deepseek-harness-thread-management-skill` | `cmsflash/deepseek-harness-thread-management-skill` at `690facc1dc9f8a993cb9511524d02fcf5ebb5ed0` |
| `thread-organization` | `thread-organization-skill` | `cmsflash/thread-organization-skill` at `a7676dd3279ed3348c9cd119c1661ed6debf0f2f` |
| `decisions-md` | `decisions-md-skill` | Portable companion, paired with Decisions |
| `work-memory` | `work-memory-skill` | Portable companion, private notes only |
| `dev-servers` | `dev-servers-skill` | Portable companion, local port registry |
| `review-loop` | `review-loop-skill` | `cmsflash/review-loop-skill` at `8e9c59ac61dccd9d40575124732811647700a9fb` |
| `chrome-agent` | `agent-browser-mcp/skills/chrome-agent` | `cmsflash/agent-browser-mcp` at `13fb67983660a486b53aace8a68cc7faa53d37a8`; clone at `skills/agent-browser-mcp` |

Review the skills with the owner before activation. The thread-management examples include the author's delegation policy; do not assume it authorizes messaging, approvals or writes for another user. Check which models the owner can use before delegating. For each row, verify `SKILL.md` declares the name in column one, then symlink its containing directory by absolute path to `~/.agents/skills/<name>`. Create the parent if missing. Reuse an identical link; never overwrite a directory, another link or a dangling link.

- For memory, follow the companion's README to initialize an empty local Git repository with just a `MEMORY.md` index. Do not add a remote or import history. Leave existing memory intact. For the port registry run `python3 ~/.agents/skills/dev-servers/scripts/dev_servers.py next --bare`.
- For thread control, follow the thread-management skill's `references/rpc.md` for the owner's own Host after startup. Verify a read-only listing first. Review-loop also needs the owner's GitHub CLI access; do not create or merge a PR to test it.
- The Chrome skill alone cannot drive a browser. Only with permission, on the Chrome machine run `npm ci --ignore-scripts` in `skills/agent-browser-mcp/server`, have the owner load that checkout's `extension/` in Chrome and configure a DSH stdio MCP client named `chrome-agent` with command `node` and the absolute `server/index.mjs` path as its argument. See [MCP configuration](packages/mcp/mcp-client/README.md). Verify with `list_connected_browsers` and let the owner select a profile. For a remote Host use an already authorized bridge or leave browser access unconfigured.

## Install the Web plugins

Clone each repository under `plugins/` using its repository name as the directory. Run the preparation step in that directory. Use committed bundles where indicated; do not rebuild them against independently downloaded harness packages.

| Plugin | GitHub source and revision | Preparation |
|---|---|---|
| Image size limit | `cmsflash/dsh-image-side-limit` at `cf6c1016587c7308e7a5dcf0a5a434b5ff4cecc0` | Build |
| Mermaid diagrams | `cmsflash/dsh-mermaid` at `fda037d5acc4724227c71b0a2ae9ebdad94f2ad2` | `pnpm install --prod --ignore-scripts --no-frozen-lockfile` |
| Read aloud | `cmsflash/dsh-read-aloud` at `cdd4d7fb150e5327961c233c9dc6d1f5ca82cd2a` | Build |
| Decisions and Q&A | `cmsflash/dsh-decisions` at `651c66e0bec7b3f6a7ab9c45e87cbe5f283d020d` | Runtime dependencies |
| Voice calls | `cmsflash/dsh-voice-call` at `1e100077f303e1c4f03a8000960b2699c635a3c8` | Build |
| Web preview panel | `cmsflash/dsh-web-preview-panel` at `35fe03131c41d3e821f333894846b521b6f71a57` | Use committed bundle |
| Automation tasks | `titanwings/dsh-automation` at `f8f43b2873a3f9dd57d86d61eb401770b2bc9ca5` | Runtime dependencies and compatibility adjustment below |
| Creator Micro | Portable companion, `plugins/dsh-creator-micro` | Only for owners: `pnpm install --frozen-lockfile && pnpm check` |

**Build:** `pnpm install --frozen-lockfile && pnpm run build`. **Runtime dependencies:** `pnpm install --prod --ignore-scripts --frozen-lockfile`.

**Shared dependencies.** From the install root, link the built fork's packages for external bundles that import them. Never replace an existing mismatched path. Verify each link on updates.

```sh
node --input-type=module <<'JS'
import fs from 'node:fs'
import path from 'node:path'
const scope = 'plugins/node_modules/@deepseek-ai'
fs.mkdirSync(scope, {recursive: true})
for (const dir of ['vendor/cordis', 'vendor/schemastery', ...fs.globSync('packages/*/*', {cwd:'deepseek-harness'})]) {
  const src = path.resolve('deepseek-harness', dir)
  const file = path.join(src, 'package.json')
  if (!fs.existsSync(file)) continue
  const {name} = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!/^@deepseek-ai\/[\w.-]+$/.test(name)) continue
  const dest = path.join(scope, name.split('/')[1])
  if (!fs.lstatSync(dest, {throwIfNoEntry:false})) fs.symlinkSync(src, dest, 'dir')
  if (fs.realpathSync(dest) !== fs.realpathSync(src)) throw Error(`Conflicting dependency: ${dest}`)
}
JS
```

**Automation compatibility.** This pinned build calls the removed `ctx.agents.roots()` API. In its `lib/index.js`, apply exactly these two substitutions to the installed copy only. Reuse an already patched copy. Stop if either original is ambiguous or the version differs. Keep the subagent exclusion; replacing both calls with `list()` would expose management tools to child agents.

```diff
-        if (!ctx.agents.roots().includes(agent)) return;
+        if (agent.session.header.origin === 'subagent' || ctx.agents.get(agent.id) !== agent) return;
-      for (const agent of ctx.agents.roots()) mountTools(agent);
+      for (const agent of ctx.agents.list()) mountTools(agent);
```

From `deepseek-harness/`, run `node apps/cli/lib/bin.js plugin --profile web add "link:$PWD/../plugins/<directory>"` for each prepared bundle in table order, substituting its directory. Check `node apps/cli/lib/bin.js plugin --profile web list` before adding on reruns. Do not duplicate packages. For Creator Micro, leave dictation off by default; follow its README to configure the owner's Mac and grant WebHID access only on a trusted origin. No device means no hardware activation.

## Configure a model

If using an organization guide, apply its provider configuration here, before starting the service. Otherwise configure a DeepSeek API key privately through the Web onboarding screen or `DEEPSEEK_API_KEY` in `$DSH_HOME/.env` (mode `600`). See [other providers](packages/llm/llm-pi-ai/README.md). Never ask for a key in chat. Preserve unrelated settings. Review the Decisions bundle's `timeZone` and override its `decisions` row with the owner's IANA zone in the Web profile patch.

Read-aloud and Voice Call require separate speech and realtime routes. Their gateway defaults read `LITELLM_API_KEY` and `LITELLM_BASE_URL` (including `/v1`). Confirm supported models and data-sharing preferences before transmitting text or audio. A chat key alone does not verify either feature. Leave unsupported routes unused and report them.

## Start and verify

Create an owner-only launch script at `~/dsh-fork/run.sh`. Set the chosen absolute `DSH_HOME`, change to the built checkout and run `node apps/cli/lib/bin.js web --no-open --host 127.0.0.1 --port <PORT>` with the chosen port. Use absolute executable paths for login services. The startup URL grants access to the machine: create `~/dsh-fork/server.log` with mode `600` before redirecting output there. Never paste that URL into a message. Register only this installation's service with launchd on macOS or systemd user services on Linux; confirm before enabling startup or persistence after logout. Otherwise run in the foreground for a local trial.

1. Check the latest startup for `did not activate` or import failures. A listing or a visible button alone does not establish that the Host plugin works. Fix failures before reporting success.
2. Have the owner open the startup link privately on the server machine. Open Decisions and Automation tasks. Choose a workspace, start a new top-level thread, and check that the seven skill names are discoverable. Ask for a harmless choice and confirm it appears in Decisions. Do not send messages, run schedules or activate hardware as a smoke test.
3. Report the plain local URL, selected home, installed plugins and skills, any omissions and any integrations still awaiting permission or credentials. Distinguish a successful boot from a verified model reply.

## Reaching it from other devices

Only on request, use a private proxy such as Tailscale Serve. Check for an existing route first. Set `--trusted-host <DNS-name>:<HTTPS-port>` before launch and verify the signed-in UI through that exact authority. Never publish a public tunnel. When a stable sign-in token is configured, the startup token works only on direct loopback; the owner must use their stable token remotely.

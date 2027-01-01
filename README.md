# SkillSync

Keep the same AI agent skills and Codex and Claude Code plugins available across all of your devices.

SkillSync stores one canonical copy of each skill in a private GitHub repository, projects the skills you choose into Codex, Claude, OpenCode, Hermes, Grok Bot, Antigravity, or any custom skill folder, and keeps every device in sync in the background. It can also apply named Codex and Claude Code plugin profiles across devices.

## Start with an agent

Paste this into any terminal-capable coding agent:

```text
Set up SkillSync completely on this device.

1. Check for Node.js matching `^20.17.0 || ^22.13.0 || >=23.5.0`, Git, GitHub CLI, and an authenticated `gh auth status`. Stop and tell me what is missing before continuing.
2. Ask whether I already have a SkillSync vault. If I do, run `npx -y @akshar5/skillsync@latest setup --repo OWNER/REPO`. Otherwise, run `npx -y @akshar5/skillsync@latest setup`.
3. Let setup detect my Codex, OpenCode, Claude Code, Hermes, Grok Bot, and Antigravity skill folders. Show me any existing standalone skills and ask which ones I want to import. `skillsync import` reads only the Codex, OpenCode, and Hermes folders; add a skill from any other folder with `skillsync add <skill-folder>`. Do not import or resolve differing skill content without asking me.
4. Install the persistent CLI with `npm install -g @akshar5/skillsync@latest`, then run `skillsync service install`.
5. Ask whether I want to sync global agent instructions. If I do, inspect my existing Codex, OpenCode, and Grok Bot AGENTS.md files, import the version I choose, and link each installed provider's global path to that profile. Only manage CLAUDE.md when Claude Code is installed. Preserve any differing unmanaged file. Grok Bot needs a separate always-apply skill to use the linked file.
6. Ask whether I want to sync installed Codex plugins. If I want one universal profile, run `skillsync plugins import --name shared --auto-adopt`; every current and future enabled user-managed plugin on an assigned device will join it. If I want a selected profile instead, inspect `codex plugin list --json`, ask which plugins are portable, and pass those exact selectors with `--plugin PLUGIN@MARKETPLACE`. Assign the profile to the devices I choose. Explain that connector sign-ins are separate and must never be copied. If Claude Code is installed, offer the same for its plugins with `--agent claude`, inspecting `claude plugin list --json` for a selected profile.
7. Verify `skillsync doctor`, `skillsync status`, `skillsync matrix`, `skillsync instructions status`, `skillsync plugins status`, and the background service. Report the vault, detected targets, auto-adoption settings, instruction and plugin profiles, service state, and anything that still needs my decision.
```

The `npx` command starts setup without requiring an existing installation. The global installation gives the background service a stable executable to run.

## Quick start

Requirements:

- Node.js matching `^20.17.0 || ^22.13.0 || >=23.5.0`
- Git
- [GitHub CLI](https://cli.github.com/) authenticated with `gh auth login`
- A private GitHub repository for your skill vault

Install SkillSync:

```bash
npm install -g @akshar5/skillsync@latest
```

Create or select a private vault and detect supported agent folders:

```bash
skillsync setup
```

Connect to an existing SkillSync vault instead:

```bash
skillsync setup --repo OWNER/REPO
```

Setup detects Codex, Claude Code, OpenCode, Hermes, Grok Bot, and Antigravity folders. Rerunning setup adds new targets and preserves existing target settings. Add a custom skill folder only when needed:

```bash
skillsync target add my-agent ~/.config/my-agent/skills
```

Repeating `setup` or `connect` for the configured checkout preserves its saved device ID and path, including after a hostname change or when using a directory alias. A different checkout uses an ID derived from the current hostname.

Then install the background service:

```bash
skillsync service install
```

On Linux, the service unit goes in `$XDG_CONFIG_HOME/systemd/user` when `XDG_CONFIG_HOME` is an absolute path, or `~/.config/systemd/user` otherwise.

The service uses an executable `skillsync` from PATH, skipping same-named directories. If none is available, it uses the current Node executable and CLI file.

Command availability checks use the running process's PATH rather than loading a login profile.

`service install` reports an error if the daemon stops right after it starts. The service saves your PATH, in the same order, when you run `skillsync service install`. If you install `codex` or `claude` later, or into a directory that was not on PATH then, run `skillsync service install` again so the service can find it. The service doesn't load your shell profile, so a `CLAUDE_CONFIG_DIR` set there doesn't apply to the plugin commands it runs.

Repeat the install, existing-vault setup, and service steps on each device.

SkillSync stores local configuration in `~/.config/skillsync/config.json`. Read errors, malformed configuration, and broken symlinks in the config path are reported instead of silently switching vaults. Repair the file or symlink before retrying; an absent config file still uses the default vault at `~/.skillsync/repo`.

Relative vault paths passed to `setup --path` or `connect --path`, target paths, and `--scan-path` values are saved as absolute paths based on the directory where you configure them. Later commands and the background service keep using those locations. To anchor a relative path saved by an older version, rerun its setup, connect, or target-add command from the original directory.

Choose the root of the vault's Git checkout for `--path`. You can use a linked worktree or clone a new vault inside an unrelated Git repository. A SkillSync vault cannot itself contain another checkout. If an existing vault path resolves to a different Git worktree, SkillSync reports that root and stops before writing vault data.

## Interactive UI

Run SkillSync without a command:

```bash
skillsync
```

Use the UI to browse skills, toggle installs, view the skill matrix, manage devices and targets, or change settings. Arrow keys move, Space toggles selected items, Enter applies, and Esc goes back.

Opening the menu or quitting leaves the existing registry alone. You can also open **Targets**, **Settings**, **Add skill from folder**, or **Import local agent skills** and back out without refreshing the registry. Choose **Browse/install skills** to refresh the list, including folder changes made while the menu was open.

## See every skill across every device

```bash
skillsync matrix
```

The matrix gives you one clean view of your vault:

```text
Skill          | laptop | workstation | server
---------------+--------+-------------+-------
git-helper     | ✓      | ·           | ✓
docs-writer    | ○      | ·           | ·
terminal-tools | ✓      | ✓           | ✓

✓ assigned  ○ detected locally  · absent
```

`○` means SkillSync found a local copy even though the skill is not assigned to that device. This distinction prevents cleanup from deleting skills that are still present somewhere.

When shortened labels would look identical, the matrix shows the ends of the names too. If they still match, it prints a numbered key with the full names below the table.

Open the editable matrix directly:

```bash
skillsync matrix --edit
```

Choose a skill, check or uncheck the devices that should have it, and select destinations for newly enabled devices. You can stage multiple rows before applying them all in one sync commit. The same editor is available under **Skill matrix → Edit by skill** in the interactive UI.

The matrix editor and **Devices** menu sync before saving and check each assignment you edited. If another session changed one of those assignments while the menu was open, SkillSync saves none of your edits. Reopen the menu to review the current assignments and try again. Changes to other skills or devices do not block the save.

If a write fails during that save, SkillSync restores the earlier assignments before a later sync can publish them. If storage also prevents restoration, repair it and run sync to recover, then reopen the editor to retry the batch. Recovery leaves independently changed files untouched for manual review.

Remote changes apply automatically when those devices next sync. If a skill is removed from every device and `delete-unassigned-skills` is enabled, SkillSync waits until every device reports the local copy gone and then removes it from the vault.

Assignments changed while a sync is already applying remain pending until a later sync deploys them.

## Sync global instructions

Global instruction locations depend on the agent:

- Codex: `~/.codex/AGENTS.md`
- Cursor CLI: `~/.cursor/rules/skillsync.mdc`
- OpenCode: `~/.config/opencode/AGENTS.md`, or `$XDG_CONFIG_HOME/opencode/AGENTS.md` when `XDG_CONFIG_HOME` is an absolute path
- Claude Code: `~/.claude/CLAUDE.md`
- Grok Bot: `~/agent-data/AGENTS.md`

SkillSync stores global instructions as named profiles. Each device selects its own profile, so devices can stay different or intentionally share one.

No device wins because it installed SkillSync first. You choose which local file to import, and exact copies are shared only when their contents match.

Codex and OpenCode use `AGENTS.md`. When the Claude Code executable is installed on a device, SkillSync also links that device’s `CLAUDE.md` to the same selected profile. Devices without Claude Code do not get a `CLAUDE.md`, even if an old Claude skill target remains configured. A differing unmanaged `CLAUDE.md` is preserved for explicit resolution.

While Claude Code is installed and a profile is selected, `~/.claude/CLAUDE.md` is automatically managed and cannot be unlinked individually, including when it was linked manually. To stop global instructions sync on this device and leave standalone local copies at every linked path, run `skillsync instructions disable`. Other global paths can still be unlinked individually while another path remains linked.

Import the version already used by a device. `skillsync instructions status` shows each agent's path on this device:

```bash
skillsync instructions import --name laptop --from ~/.config/opencode/AGENTS.md
```

If Codex and OpenCode on that device should use the same profile, link the other global path:

```bash
skillsync instructions link ~/.codex/AGENTS.md
```

Settings suggests unlinked provider paths when you link another instructions file. Its OpenCode suggestion is `$XDG_CONFIG_HOME/opencode/AGENTS.md` when `XDG_CONFIG_HOME` is an absolute path, or `~/.config/opencode/AGENTS.md` otherwise.

If an editor replaces a managed link with a regular file, automatic sync leaves that file untouched. To preserve a backup and restore the selected profile, run:

```bash
skillsync instructions enable --profile laptop --path ~/.codex/AGENTS.md --use-vault
```

For Cursor CLI, link an always-apply `.mdc` rule to the same profile:

```bash
skillsync instructions link ~/.cursor/rules/skillsync.mdc
```

SkillSync generates this rule from the selected `AGENTS.md` profile. Destinations named `skillsync.mdc` use Cursor's rule format, including paths through symlinked directories. Edit the profile and run `skillsync sync` to refresh the rule; the generated `.mdc` file cannot be imported as a profile.

If refreshing a generated Cursor rule fails, SkillSync keeps the previous complete rule until a later successful sync.

When unlinking or disabling detaches a managed Cursor rule, SkillSync leaves a standalone copy with the latest profile content, even if the generated file is missing. To recover a replaced Cursor link, use the `--use-vault` command above with `~/.cursor/rules/skillsync.mdc` as the path.

Cursor CLI discovers rules in parent directories, so this home-directory rule applies to projects beneath your home. For projects outside your home directory, use a project-level Cursor rule or `AGENTS.md`. `~/.cursor/AGENTS.md` is not a global instruction location.

Cursor CLI can also read skills projected to `~/.agents/skills` or `~/.codex/skills`; a separate Cursor skill target is unnecessary. See [Cursor's skill locations](https://cursor.com/docs/skills).

On a Grok Bot computer, link the selected profile to its instruction file:

```bash
skillsync instructions link ~/agent-data/AGENTS.md
```

Grok Bot does not load this file automatically. It needs a separate always-apply skill under `~/agent-data/workflows` to use the instructions.

Import another device’s different version under another name, or switch it to an existing profile:

```bash
skillsync instructions import --name workstation --from ~/.codex/AGENTS.md
skillsync instructions use laptop
```

You can also select the profile used by another device. Remote assignments apply when that device next syncs:

```bash
skillsync instructions use-device laptop --device workstation
```

Set instruction destinations on the device that owns them. The `--path` option applies only to the current device.

Exact-content imports reuse an existing profile by default. If a device sharing a profile should diverge, fork it before editing:

```bash
skillsync instructions fork workstation-personal
```

Editing a shared profile updates every device assigned to that profile. View profiles, assignments, pending changes, and unmanaged global files with `skillsync instructions status`. SkillSync preserves replaced local paths as timestamped backups and never overwrites unmanaged replacements during background sync. `link`, `fork`, and commands with an explicit `--path` replace only the files you name. Other files you edited locally stay as they are, and sync reports them.

A local file stays in place until its link replaces it. SkillSync makes an independent backup of the file and checks it again just before replacement. If an editor saved new contents in place or replaced the file in the meantime, SkillSync leaves the edit in place and reports where it kept the backup. Sync also leaves broken links alone when it cannot resolve the target directory.

If setup fails, SkillSync removes redundant backups and lists the backups it kept for paths it already linked. Automatic Claude adoption restores the original file if saving the configuration fails and the provisional link is still in place. If you saved a new file there, SkillSync keeps both your edit and the backup.

If a fork fails before any device selects or reports its new profile, SkillSync removes that unused profile so the same fork command can retry. An already selected or partly applied fork stays complete; repair the reported error and select it with `skillsync instructions use <name>`.

Disabling instructions on another device queues the change for its next sync. Status shows the pending disable and its last applied profile until that device applies the change.

If another device selects a profile during cleanup, sync restores any missing instructions and Cursor rule before pushing. After an interruption, `sync --no-pull` retries the restore using the last fetched assignments. If a folder or a staged draft blocks the restore, sync stops and names the path. Move the folder aside or save the staged copy outside the vault and unstage that path, then retry.

Repeat `--to` to import instructions to several destinations, or pass a comma-separated list. The same forms work for `--target`, `--skill`, and `--plugin` when selecting multiple items.

New target names cannot contain commas. For an older target or a skill with a comma in its name, quote the value and escape each literal comma, as in `--target 'work\,old'`, `--skill 'a\,b'`, or `--exclude 'a\,b'`. If a list also matches an existing name, SkillSync asks you to disambiguate. Use `--target work --target old` for two separate targets.

Instruction destinations are saved as absolute paths when you import, select, enable, or link a profile, so later commands keep using the same files from any directory. For a relative destination saved by an older version, reselect its profile from the original directory to anchor the existing paths.

After a profile switch, the old profile remains available while any device still selects it or reports it as applied. If another device selects or applies a profile before its removal is pushed, sync restores it before retrying the push. If the removal was published first, sync rejects a new assignment to that profile. Select an available profile or disable the assignment, then sync again.

Disabling leaves standalone local copies, including links left by an interrupted profile switch. Replacing managed paths with an explicit `--path` or `--from` also leaves the old linked files as standalone copies, except `~/.claude/CLAUDE.md` while Claude Code is installed, which follows the newly selected profile. A file the new path reaches through a directory symlink stays linked, and so does one it reaches through alternate casing on a case-insensitive filesystem, under the name it was saved with. Project-specific `AGENTS.md` and `CLAUDE.md` files are not affected.

Unlinking a managed file leaves a standalone local copy unless another configured path reaches the same directory entry. A directory symlink or alternate casing on a case-insensitive filesystem can make two paths reach one entry. The remaining path stays linked to the profile. If writing a standalone copy fails, the managed link is kept so the operation can be retried.

## Sync Codex and Claude Code plugins

Codex installs plugins per environment. SkillSync stores the selected plugin identifiers in a named profile, assigns that profile per device, and additively installs anything missing during sync.

For one universal profile containing every current and future eligible plugin on its assigned devices:

```bash
skillsync plugins import --name shared --auto-adopt
```

For a selected profile instead, choose plugins interactively:

```bash
skillsync plugins import --name selected
```

Or list them explicitly in a non-interactive environment:

```bash
skillsync plugins import --name shared \
  --plugin gmail@openai-curated,github@openai-curated
```

Assign the profile to other registered devices:

```bash
skillsync plugins use shared --device arch
skillsync plugins use shared --device devbox
skillsync plugins status
```

The other device installs missing plugins on its next sync. With auto-adoption enabled, every assigned device also contributes its durable, enabled user-managed plugins to the effective profile. Installing a plugin on the VPS therefore adds it to `shared` during the VPS's next sync, and the Mac and other assigned devices install it after they sync.

SkillSync derives this union from separate per-device reports instead of having devices rewrite one profile file. Concurrent device syncs therefore update different files. Product-managed, disabled, cached, and hosted-session-only plugins never join the union.

Device reports contain only durable user-managed plugin selectors and whether each plugin is enabled. Codex-owned packages, package versions, authentication metadata, and temporary inspection failures stay local, so routine Codex updates do not create vault commits. A failed inspection also leaves the device's last successful report unchanged. Missing inventory lists or entries without plugin identifiers count as inspection failures.

Plugin listing reports directory read failures instead of treating unreadable profiles or assignments as empty.

Automatic adoption is off unless `--auto-adopt` is supplied. Change it later with:

```bash
skillsync plugins auto-adopt shared on
skillsync plugins auto-adopt shared off
```

Existing extra plugins remain installed, and SkillSync never uninstalls plugins; to drop one from a profile, use `skillsync plugins remove` (see below). Once an automatically adopted plugin propagates to other devices, it remains part of their reported inventories; disabling auto-adoption stops future additions but does not uninstall anything already present. A disabled desired plugin stays pending; enable it from Codex's `/plugins` interface. Profiles synchronize plugin selection, while Codex continues to manage bundle versions and upgrades. Start a new Codex session after plugins are installed.

Plugin installation and connector authorization are separate. For example, SkillSync can install the Gmail plugin on a VPS, but it does not copy the Mac's Google OAuth session, API keys, cookies, or other credentials. If both Codex environments use the same account or workspace, its connector authorization may already be available; otherwise Gmail requires sign-in there. Environments that cannot complete the connector's sign-in flow may have the plugin installed but still be unable to use Gmail.

SkillSync imports durable, user-managed installs reported by `codex plugin list`. It ignores product-managed runtime plugins, marketplace caches, and plugins injected only into a hosted session. A T3 Code session may expose a plugin even when the machine's standalone Codex CLI does not consider it installed; that session provisioning is owned by the host and is not synchronized by SkillSync.

### Claude Code plugins

Add `--agent claude` to any `plugins` command to manage Claude Code plugins the same way. Without it, commands manage Codex plugins. Each agent has its own profiles and assignments, so a profile lists only that agent's plugins.

```bash
skillsync plugins import --agent claude --name shared --auto-adopt
skillsync plugins use shared --agent claude --device vps
skillsync plugins status --agent claude
```

With auto-adoption on, a plugin you install with `claude plugin install` or `/plugin` on one assigned device is installed on the others at their next sync. SkillSync imports user-scope plugins from `claude plugin list`. It skips Claude Code’s built-in plugins (`@builtin`), project and local scope installs, plugins loaded from `~/.claude/skills` (`@skills-dir`), plugins synced from your claude.ai account, and plugins from marketplaces that another device couldn't add the same way: ones added from a local folder or file, Git marketplaces that use a sparse checkout or a custom `marketplace.json` path, and web addresses that contain a username, password or query, which can hold credentials. If two devices use one marketplace name for different repositories, only plugins from one of them are adopted, and sync names the ones it skipped.

Claude Code keeps managing plugin files and versions; SkillSync never copies them into the vault. A Claude profile records where each third-party marketplace comes from, such as `hyperframes` from `heygen-com/hyperframes`. A device without that marketplace adds it with `claude plugin marketplace add` before installing. Anthropic's built-in directory needs no entry. An older report made with a different marketplace order can appear pending until that device syncs with the updated client.

If an older profile names an unsupported source, the profile stays pending. SkillSync skips installs and updates from that marketplace, even if a different repository has the same name. It also skips those plugins when adopting from older device reports. Other marketplaces still sync. Re-import the profile using GitHub shorthand (`owner/repo`), an SSH remote, or an HTTP or HTTPS URL without credentials or a query. SkillSync checks new profiles and reports before pushing. If an older version saved a credential, rotate it. Re-importing leaves the old commit in Git history.

Only enabled plugins that have not been removed from the profile can supply a marketplace source from another device. When the profile names a repository, SkillSync skips reported plugins without a matching source. An installed plugin whose local marketplace is missing stays pending until Claude lists that source again.

You can remove plugins from an unsupported marketplace one at a time. Each removal takes effect immediately. SkillSync waits until the last unsupported source is gone before rewriting the old profile.

If marketplace checkout metadata is unreadable or invalid, SkillSync reports an inspection failure and retries on the next sync.

Claude Code auto-updates its official marketplaces, but third-party marketplaces stay off unless you turn auto-update on in `/plugin`. SkillSync never edits Claude Code's settings. At most once a day, each device with a Claude profile runs `claude plugin marketplace update` for marketplaces with the same source as the profile. It runs `claude plugin update` for installed user-scope plugins in the profile, skipping local-only plugins and plugins whose marketplace source differs from the profile. The service and `skillsync sync` run this after skill sync finishes, so it never holds up the sync that started it or blocks another sync, and a run stops after 10 minutes. A sync whose push fails skips the daily update until a sync succeeds. If an update fails, `skillsync plugins status` shows the error until the next daily attempt. If you prefer Claude Code's own auto-update, turn it on for a marketplace from the Marketplaces tab in `/plugin`; the daily update does no harm either way. Restart Claude Code to load updated plugins.

### Failures and removals

If a local plugin inspection fails, `skillsync plugins status` identifies the last reported inventory or says that no report exists. It only lists missing or disabled plugins for the assigned profile revision.

When an install fails, `skillsync sync`, the service log, and `skillsync plugins use` show why, and `skillsync plugins status` lists it as failed with the reason, for example a plugin that needs approval in `/plugin`. The service does not retry that install until the profile changes. Run `skillsync sync` or `skillsync plugins use` to retry it now. A sync that cannot reach Codex or Claude Code reports it and keeps syncing skills.

If an agent CLI does not list its plugins within 30 seconds, for example because its plugin service is unreachable, sync reports the timeout, keeps the last plugin report, and finishes everything else. It then skips that agent's plugins for an hour, so later syncs do not wait again. Codex can need minutes to refresh its plugin catalog, so the background service then lets one listing run for up to five minutes after the sync has finished, and later syncs use it, including the ones you run yourself.

Listing plugins is slow, so sync and `skillsync plugins status` share a private copy of the last successful listing for up to a day. SkillSync lists plugins again when the agent's plugin files change, before it installs anything, and when you run `skillsync plugins use`. Checking status can refresh this copy even on a device without a plugin profile. It does not publish a device report.

To stop syncing a plugin:

```bash
skillsync plugins remove hyperframes@hyperframes --agent claude
```

This removes the plugin from this device's profile and records the removal under `plugins/removed/` (`plugins/claude/removed/` for Claude), so auto-adoption doesn't add it back while other devices still have it installed. `plugins show` and `plugins status` list removed plugins. SkillSync never uninstalls plugins. The command lists the devices that still report the plugin and the command to uninstall it on each one (`claude plugin uninstall` or `codex plugin remove`).

Devices running SkillSync 0.14.0 or older don't know about removals. Until they upgrade, a removed Codex plugin that is still installed on one of them comes back through auto-adoption, and old and new devices compute different versions of the profile, so each shows the other as pending. Claude profiles aren't affected, because those versions don't sync Claude plugins.

Reinstalling a removed plugin with `claude plugin install` or `codex plugin add` doesn't bring it back into the profile; only `skillsync plugins import` clears a removal. Run it on a device that has the plugin installed. `skillsync plugins import --name shared --auto-adopt` restores every removed plugin still installed on that device. `--plugin x@y` replaces the profile's own plugin list, so list every plugin it should keep.

## Add and install skills

Add a local skill folder to the vault:

```bash
skillsync add ~/path/to/my-skill --name my-skill
```

Relative paths such as `skills/example` use the local folder when it exists.

Add a skill from GitHub:

```bash
skillsync add https://github.com/example-org/example-skill --skill example-skill
```

Use `--name` to override the name of one selected remote skill. For repositories containing multiple skills, select one with `--skill` first. A root skill without a frontmatter name uses the repository name.

Append `#branch` or `#tag` to select a Git ref. For example, `skillsync add team/tools#fix#42` imports the branch named `fix#42`.

Use `--list` to preview the skills in a Git source without adding anything to your vault. Use `--no-install` to skip choosing an install destination as part of `add`.

When adding a skill, press Esc at the install question or target picker to cancel the entire add. To save the skill in the vault without installing it, answer **No** to the install prompt or clear all targets and press Enter.

Install a vaulted skill on this device:

```bash
skillsync install my-skill --target codex
skillsync install my-skill --target codex,claude
```

If the skill isn't in this device's vault yet, SkillSync pulls first, so you can install something another device just added. `skillsync pack install` and `skillsync plugins use` do the same.

Use `--global` to record a device-level install without projecting the skill into a particular agent folder:

```bash
skillsync install my-skill --global
```

If the skill name starts with a dash, put any options first and the name after `--`.

```bash
skillsync install --target codex -- --demo
```

Import skills already in a supported agent folder:

```bash
skillsync import codex
skillsync import opencode
skillsync import hermes
```

Imports skip existing managed projections at configured target paths, so rerunning an import only processes standalone skills.

When you add or import a skill with an install target, SkillSync holds the vault lock until it saves that skill's assignment. A background sync with automatic cleanup enabled can no longer remove the skill between those steps.

Manual `add` and agent imports recognize existing skills at configured targets through directory aliases and convert them to managed projections.

An unreadable source directory stops discovery before any skills are imported. Repair the reported permission or I/O error and retry. A missing agent skills directory still reports that no skills were found.

Codex setup detection and imports use `$CODEX_HOME/skills` when `CODEX_HOME` is set. OpenCode setup detection and imports use `$XDG_CONFIG_HOME/opencode/skills` when `XDG_CONFIG_HOME` is an absolute path. Otherwise, it uses `~/.config/opencode/skills`. Rerunning setup preserves paths for targets you have already configured.

When a same-named skill already exists in the vault, SkillSync keeps identical content as one skill and asks before resolving different content. Non-interactive commands skip different-content conflicts unless you choose a conflict policy explicitly. Renaming with `--conflict rename --as new-name` preserves the original source and honors `--target` and `--global` for the renamed skill.

Repeating `add` for unchanged content with the same targets preserves its registry timestamp and vault history. Adding a destination or overwriting changed content still syncs normally.

Managed links and copies are detected by their vault name, even when `SKILL.md` retains the source name. Unmanaged folders still use the `SKILL.md` frontmatter name when present, otherwise the folder name. When neither contains an ASCII letter, digit, `.`, `_` or `-`, as with a folder named `翻译`, the folder name is used as written, unless it is spelled in decomposed Unicode, which Git on macOS can store differently: the vault refuses that name, so the folder stays local until you rename it or give its `SKILL.md` an ASCII name.

Some skills in agent folders belong to the agent itself. SkillSync still detects them, so a vault copy of one stays protected from unassigned-skill cleanup, but it never offers to import, adopt, replace or remove them. Vendor skills stop being offered after the next sync or scan, which records them. `skillsync scan` labels them as not offered. Vendor skills are those below one of these folders:

- A plugin bundle: a folder without its own `SKILL.md` that contains a `.claude-plugin` or `.codex-plugin` directory. A folder with `SKILL.md` is always an ordinary skill, and the scan path itself is never treated as a bundle.
- A Claude Code account-sync bucket: a folder named `<uuid>_<uuid>` inside a folder named `synced`, holding a `manifest.json` file.

SkillSync's own links and copies are never vendor skills. Adding a Git source with `skillsync add` still finds skills inside plugin bundles.

Detected names must satisfy the vault's skill-name rules. An invalid name stops the scan before it replaces the last valid inventory. Correct the reported folder name or `SKILL.md` name, then scan again.

## Share personal skills across agents

By default, a new skill stays with the agent that adopts it. To share newly adopted skills across Claude, Codex and Antigravity on this device, use the target names from `skillsync status`.

```bash
skillsync share set --target claude,codex,antigravity
skillsync share show
```

For example, after Claude creates `~/.claude/skills/notes/SKILL.md`, the next sync links the vault copy into Claude and Codex and writes a real copy for Antigravity. A target with auto-adoption off can receive skills but won't contribute local folders. Existing folders stay on their original baseline. Plugin and account-managed skills stay outside automatic adoption.

To include skills already assigned to a group member, preview the additions first. Use `--exclude` for skills that should keep their individual assignments.

```bash
skillsync sync
skillsync share set --target claude,codex,antigravity --include-existing --exclude local-notes --dry-run
skillsync share set --target claude,codex,antigravity --include-existing --exclude local-notes
```

`--include-existing` fills missing assignments once. It leaves unassigned vault skills, global-only installs and unrelated targets alone. It skips occupied paths and reports the conflict. Codex also reads `~/.agents/skills`. A skill assigned there counts as available to Codex, including when that target adopts a new skill. Leave that folder out of the group to avoid installing twice.

Sharing applies when SkillSync first adopts an unassigned skill on this device. Explicit installs and removals still work per target. For example, `skillsync uninstall notes --target codex` keeps that assignment off on later syncs. Running `--include-existing` again explicitly fills gaps, including previous removals, so review the preview and exclude any exceptions.

Each `share set` replaces the group and exclusion list. Excluded skills can still be adopted by their original target. `skillsync share off` stops future sharing and leaves installations in place. Removing a target drops it from the group. Sharing turns off when fewer than two members remain.

The group and exclusions stay in this device's private settings. Other devices see ordinary assignments and need no migration. An older client running on this same device can discard the setting when it saves local paths. Restart the background service after upgrading.

## Automatic skill adoption

New targets automatically adopt new skills created inside their managed folder. For example, if Codex creates `~/.codex/skills/my-new-skill`, the next SkillSync run adds it to the vault, assigns it to Codex on that device, and replaces the standalone folder with a managed projection.

SkillSync first records the skills that already exist when a target is added. It only auto-adopts skills that appear after that baseline, so connecting an existing folder does not unexpectedly upload everything in it. Changing a target or scan path establishes a fresh baseline for the new location.

Running `target add` again for the same folder keeps its mode and any parent folder it scans. For example, changing Hermes to copy mode keeps scanning the rest of `~/.hermes/skills`. For a separate scan location, supply `--scan-path` again. An existing target with adoption off stays off until you turn it on with `skillsync target auto-adopt <name> on`.

When you turn auto-adoption back on, SkillSync records the folders already present in each newly enabled target. Skills created while it was off stay local unless you explicitly import them. Targets that were already on still adopt their pending skills.

The baseline tracks each skill's path, including same-name folders and directory aliases. Removing one path does not make another pre-existing path eligible for adoption.

If the final sync report cannot be saved, repair the reported storage error and run sync again. Newly adopted skills remain eligible for retry after their original folders are restored.

On upgrade from an older baseline or migration from a legacy manifest, the first scan refreshes the baseline without adopting existing folders. Later scans adopt newly created skills as usual. Target settings and instruction paths are preserved.

Automatic adoption requires a folder directly inside the target whose folder name matches the skill name. Scan and install paths can use different directory aliases for the same folder in both copy and symlink modes. Nested folders, mismatched names, and symlinked skill folders remain detected for explicit import.

A new skill that fails the content check, for example because it contains a symlink or something that looks like a secret, is skipped with a warning and left untouched. So is one with a file SkillSync isn't allowed to read. The rest of the sync continues. Fix the folder and add it with `skillsync add`.

Removing or moving a target cleans up its owned projections, including pending uninstalls. Skills still assigned to another target sharing the same folder remain in place. Unmanaged folders and locally edited copies stay protected.

Before moving an existing target, SkillSync checks the proposed destination for conflicts and required write access. A refused move leaves the existing target path and projections intact; fix the destination and repeat the move.

Disable auto-adoption for every target on the current device:

```bash
skillsync auto-adopt off
```

Enable it again:

```bash
skillsync auto-adopt on
```

Check the current device setting:

```bash
skillsync auto-adopt show
```

You can also override one target:

```bash
skillsync target auto-adopt codex off
skillsync target auto-adopt codex on
```

Or create a target with adoption disabled from the start:

```bash
skillsync target add codex ~/.codex/skills --no-auto-adopt
```

On a Grok Bot computer, setup detects `~/agent-data/workflows`. You can also add it manually:

```bash
skillsync target add grok ~/agent-data/workflows
```

Antigravity targets (`antigravity`, `~/.gemini/config/skills`, and `~/.gemini/antigravity/skills`) always use `copy` mode instead of symlinks, because Antigravity blocks reading skill files symlinked into the SkillSync vault. Setup detects `~/.gemini/config/skills` (or `~/.gemini/antigravity/skills`), and existing Antigravity targets previously configured in `symlink` mode switch to real materialized copies on the next `skillsync sync`.

Target names `global` and `@global` are reserved for device-global installs. If an existing target uses either name, remove it and add the same folder under a different name before assigning skills to it.

If a different skill with the same name is already in the vault, SkillSync leaves both copies untouched and reports the conflict.

Inspect local targets without adopting, applying, committing, or pushing anything:

```bash
skillsync scan
skillsync scan --json
```

If a skill folder or its `SKILL.md` links to a missing file or loops back on itself, `scan` shows the link and its destination. `sync --dry-run` lists planned removals and replacements and warns about broken links outside those changes. Sync and the background service warn about links that remain broken after applying changes. Repair or remove links you own. SkillSync leaves unmanaged links in place and refuses to install over them. This includes shortcuts you name differently from the vault skill and same-name shortcuts that point to another agent's link. A working shortcut to the assigned vault skill already satisfies a symlink assignment. SkillSync keeps the shortcut when you remove the assignment and asks you to move it before switching to copy mode.

`scan --json` lists these warnings in `brokenLinks` with `target`, `path` and `destination`. Link paths stay on this device and never enter the shared inventory.

If removing a managed link would break another assigned shortcut, SkillSync keeps the link and reports both paths. This also applies when the shortcut reaches a different skill through a directory alias. Move the shortcut aside and run `skillsync sync` to give the other agent a direct link. You can then retry the removal. Removing the shortcut's own target leaves your alias and shortcut in place.

If the target or scan folder itself is a broken link, a symlink loop, or a regular file, SkillSync stops and shows the path to repair. This preserves the last inventory until the folder is accessible again. Before adopting a skill, sync also checks that targets do not overlap and that agents sharing a folder use the same mode. You can still configure a folder before creating it or point to a working directory symlink. To stop using a broken path, run `skillsync target remove <name>` or `skillsync target add <name> <new-folder>`. Both leave the file or broken link at the old path untouched.

If a different target blocks sync after a removal, the removal still takes effect locally. Repair the reported path and run `skillsync sync` to share the change.

## Manage another device

List registered devices and their sync state:

```bash
skillsync device list
skillsync device show workstation
skillsync installed --device workstation
```

`device show` and `installed` look up the selected device by its exact ID. You can still inspect it when another device has a malformed report. `device list` checks every device and reports the file that needs repair.

Assign or remove a skill on another device:

```bash
skillsync install my-skill --device workstation --target codex
skillsync uninstall my-skill --device workstation --target codex
```

This changes the desired assignment in the private vault; it does not require SSH. If the other device is offline, the change remains pending. Its SkillSync service pulls and applies the assignment the next time it runs.

The vault keeps cross-device assignments separate from device-reported local state:

```text
skills/          canonical skill folders
devices/         desired assignments, editable from any connected device
state/           local targets and inventory reported by each device
globals/AGENTS.md  the shared global instruction profile
globals/agents/  other named global instruction profiles
globals/cursor/  Cursor rules generated from instruction profiles
globals/assignments/  each device's selected instruction profile
plugins/profiles/  named Codex plugin selections
plugins/assignments/  each device's selected plugin profile
plugins/state/  installed, missing, disabled, and applied plugin state
plugins/removed/  plugins removed from each profile, kept out of auto-adoption
plugins/claude/  the same four folders for Claude Code plugins
registry.json    generated skill index
vault.json       vault-wide settings
```

This separation lets one device safely edit another device’s assignments without taking ownership of the other device’s paths, inventory, or applied status.

Malformed device assignments or inventories stop sync with an error naming the state file. An unreadable device inventory also stops cleanup of skills and instruction profiles.

## Skill packs

Run `skillsync groups` to regenerate pack manifests and group pages from `groups.json`. Packs removed from the configuration, or left without available skills, disappear from the generated outputs. Cleanup preserves unmanaged files and edited group pages.

Each generated pack needs its own manifest and group page. `skillsync groups` checks for existing output aliases before syncing. Generation prepares all changes before replacing the README, group index, manifests, or pages. If a replacement fails, SkillSync rolls back earlier changes and reports any files it could not restore. If a check reports overlapping names, rename one pack or give the existing file the configured spelling before regenerating.

When multiple outputs are new, generation checks their names in a temporary subdirectory of each output directory. This check assumes the subdirectory inherits its parent's filename rules. Read-only previews show the planned names.

`groups.json` must be an object. Its optional `packs` field maps pack names to arrays of skill names or objects with a required `skills` array. Optional pack titles and descriptions must be strings. The optional `sources` and `categories` maps each associate a label with an array of skill names. Missing `skills` is an error; use `"skills": []` for an intentionally empty pack. Invalid configuration stops generation before commits or generated-file changes; use `"packs": {}` to remove every generated pack explicitly.

`skillsync pack list` reads existing pack manifests without initializing or changing the vault. Run `skillsync groups` to apply changes from `groups.json` before listing or installing updated packs. For a pack name that starts with a dash, put options first and the name after `--`, as in `skillsync pack install --target codex -- --demo`.

Pack installation validates every member and the requested destinations before saving assignments. A missing skill or invalid destination leaves the pack's assignments unchanged. A valid pack saves one desired-state revision, then syncs as usual.

## Remove skills

When you remove several managed skills in **Browse/install skills** or **Installed on this device**, SkillSync saves the assignment changes together. If your selection includes standalone folders, it checks and removes each skill separately.

Remove a skill from one device:

```bash
skillsync uninstall my-skill
```

With no destination options, uninstall removes all assignments for that skill on the current device, including global installs. Use `--device id` or `-d id` to select another device, `--target codex,claude` or `-t codex,claude` to select targets, or `--global` to remove only the global assignment. Value-taking options require a non-empty value rather than another flag, and an explicit target list must contain at least one name. Uninstall rejects missing values and empty target lists before vault initialization, sync, or removal. If the selected device has no assignment matching the skill and destination options, uninstall fails with `No matching assignment for <skill> on <device>` and commits and pushes nothing. Uninstall still removes an assignment whose skill folder has already left the vault.

Use **Sync selected from vault** in **Installed on this device** to update skills at `<install-folder>/<skill-name>`, including standalone folders left after a refused install. SkillSync saves assignments together for skills with the same destinations. It asks for confirmation and retains a recoverable backup before replacing standalone folders. Nested or differently named detected folders are reported as skipped and stay unchanged. Confirmed uninstall still supports those folders.

In the **Installed on this device** menu and `skillsync scan`, a local skill is classified as managed only at its configured projection path with a vault-owned symlink or copy marker, including when its containing directory has a symlink alias. Same-named standalone folders and folders left after a refused install remain unmanaged. Uninstall asks for confirmation before removing standalone folders. Standalone removal skips folders outside the target's install folder, the install folder itself, and symlinked paths.

Standalone removal checks directory permissions before deleting files or changing that skill's assignments. If a folder or its parent is read-only, make it writable and retry; SkillSync does not change those permissions automatically.

Selected vault updates and confirmed standalone removal also accept different scan and install aliases of the same physical folder. Updates still require confirmation before replacing a standalone folder and preserve its contents in a recoverable backup.

Delete it from the vault and every device:

```bash
skillsync delete my-skill
```

For names starting with a dash, put options before `--`.

```bash
skillsync uninstall --target codex -- --demo
skillsync delete --yes -- --demo
```

After confirmation, deletion pulls the vault before removing the skill and its assignments, including assignments pushed by other devices since this checkout last synced. If the pull fails, deletion stops before removing the skill or changing assignments. If the vault has no folder, registry entry, or device assignment for the name, deletion fails with `Skill not found in vault` and commits and pushes nothing. A skill whose folder is already gone still deletes, clearing its assignments on every device. Deleting one skill preserves other skills' target and global assignments, including assignments in legacy device manifests.

Vault deletion validates every desired device document before rewriting assignments. If a document is malformed, repair the reported file and retry. Assignment edits and deletions stop if an affected device cannot advance to a safe integer generation.

Explicit deletion and automatic cleanup support imported read-only directories, including the skill root. They retain the complete skill with its original permissions under Git's private `skillsync/deleted-skills/` directory, or `.skillsync-local/deleted-skills/` in a plain vault. These backups stay on this device, are not indexed as skills, and are not automatically pruned. With Git metadata on another filesystem, deletion stages beside the skill and copies the backup into Git metadata before updating assignments and the registry.

If a metadata write fails, deletion restores the skill and the original bytes and permissions of changed registry and assignment files. If rollback also fails, SkillSync reports both errors. Repair the reported error and retry deletion.

By default, unused skills remain in the vault. To clean them up automatically during full syncs:

```bash
skillsync policy set delete-unassigned-skills on
```

A full `skillsync sync` then removes a vault skill only when it has no assignment on any device and no device reports a detected local copy. Existing unassigned skills are included, while detected local skills are protected. Changes made for another device remain protected until that device syncs and reports its updated local state.

SkillSync backs up each unused skill separately and updates the registry once for the whole batch. If a move or the registry update fails, it tries to restore every folder it moved. If a new folder blocks restoration, SkillSync leaves it alone and tells you where to recover the original.

If another device starts using a skill before cleanup reaches the remote, SkillSync restores the whole folder from Git. If Git cannot compare the vault branch with its upstream, sync stops and keeps the cleanup record. Fix the reported error and run `skillsync sync` again. Even `sync --no-pull` retries pending restores using the last fetched assignments before pushing. A recreated skill with its own `SKILL.md` stays in place. If another folder without `SKILL.md` occupies the path, move it aside before retrying. If Git still has a staged draft under that path, sync names the file and stops. Save the staged copy outside the vault and unstage it before retrying.

Automatic cleanup rechecks current policy and references while holding a private per-vault references lease through deletion or restoration. Skill imports, registry updates, assignment commands, report publication, policy saves, and SkillSync-managed Git pull/rebase use the same cross-process lease. A competing writer fails busy and can be retried. If a report publishes changed detections for the syncing device after its scan starts, sync stops for a retry and preserves that report instead of replacing it with the older scan. Standalone reported scans use the same checkpoint through publication. A private publication revision changes even for identical inventories, so repeated observations and inventories that change away and back cannot bypass the check. The revision is checked under references again at applied-report publication, including syncs without a pull. An install committed first protects the skill, including one another device pushes after cleanup removed the skill here but before that removal was pushed: the skill is restored before pushing; after deletion, assignment commands reject the missing canonical skill even if stale registry metadata remains. Explicit vault deletion still removes assigned skills intentionally.

First-use private state initialization and legacy path migration recheck missing state under the same references lease, preserving setup completed by another process. Already initialized state keeps its existing read path.

The references lease covers cooperating SkillSync writers on this checkout. Manual file edits and external Git commands do not gain freshness guarantees. Git pull/rebase holds references during the network operation and working-tree update, then releases it before reconciliation. Ordinary planning, projection deployment, and target scans run outside references; only their report publication acquires it. Idle syncs do private lease metadata and publication-revision I/O without changing Git-tracked state or rewriting unchanged device reports. Device report batches, managed Git updates, and legacy report migration first persist an in-progress barrier. Report batches never restore an earlier revision; an incomplete rollback or terminated writer keeps older observations blocked. Target, instruction, and adoption-setting changes checkpoint their loaded report before publishing it. If completion or revision persistence fails, outstanding scans stay blocked until a successful retry or fresh report publication; repairing storage and retrying sync with pull enabled completes the Git barrier. The per-vault revision also advances after managed Git updates and report migration; a competing report from any device can conservatively require a retry. Bulk assignment commands acquire one references lease for the batch.

Permission and I/O errors during scanning stop sync before it replaces the saved inventory or deletes unused skills.

## Sync and status

Run a sync immediately:

```bash
skillsync sync
```

Sync leaves `registry.json` untouched when its entries and metadata are unchanged.

A Git checkout accepts one SkillSync sync at a time, through pull, local reconciliation, and push. When a sync is already running, both terminal commands and the background service wait up to a minute for it to finish. If the vault is still busy, the service reports the conflict and retries on its next cycle. Linked worktrees have their own locks, and optional agent plugin updates run after the sync lock is released.

Sync includes new vault files even if `status.showUntrackedFiles` hides them from `git status`. To keep an untracked file local, add it to the vault's `.git/info/exclude` before syncing.

If another device pushes first, sync pulls its changes, validates and applies them locally, and updates the device report before retrying the push once. A second rejection stops sync with an error.

If the connection to the remote goes quiet for about a minute, for example after a laptop sleeps, the sync fails and the next one retries. To use other limits, set `core.sshCommand` or `http.lowSpeedLimit` and `http.lowSpeedTime` in Git, or the matching `GIT_` environment variables. SkillSync then leaves them alone.

If Git signs your commits but the signing key is unavailable, for example to the background service, SkillSync commits without a signature so that sync continues. Commits stay signed whenever signing works. A vault repository that requires signed commits still rejects the unsigned ones.

When another device deletes a skill whose folder here still holds other files, such as caches or files you added, sync moves those remnants into Git's private `skillsync/deleted-skills/` directory before validating the vault and removing stale projections. These backups stay on this device and are never synced.

If preserving those files fails, repair the reported storage or permission error and run sync again. Sync records each pull's starting Git revision privately and saves the identities of pending remnant folders before moving them. Retries retain unfinished backups across later pulls without moving a new folder created at a completed backup's old name.

If the filesystem cannot prove a folder's identity after an interrupted backup, sync keeps the recovery state and reports the affected folder. Move that folder outside the vault to preserve its contents, then run sync again. This can occur on filesystems that do not provide stable creation times.

When two devices change the same skill or file at once and Git cannot combine the changes, everything else still syncs. The version that reached the remote first stays in the vault, and the other device saves its own version under `.git/skillsync/conflicts/`. A skill counts as one unit, so agents never get half of each version. `sync`, `status`, `doctor` and the service log name the saved copy until you delete it. To combine the two, copy what you still want into the vault, sync, and delete the saved copy. If you deleted a skill that another device changed or added files to, the skill stays in the vault and sync says so.

Before checkout, SkillSync also saves local files that Git ignores if the incoming version would overwrite them. It repeats this check when resuming an interrupted pull. If an incoming file replaces a folder where you added or edited files during the interruption, SkillSync saves the folder in the same conflicts directory.

Sync resolves conflicts in a private Git worktree. Agents keep reading the live files without conflict markers. Git locks the branch before updating the vault. If the update is interrupted, the next sync finishes it before committing anything, even with `--no-pull`. So does any command that changes the vault, before it writes. That includes replacing files that a crash or a full disk cut short. SkillSync and Git also flush each change to disk before recording it, so a power cut cannot leave the vault unreadable or send empty files to other devices. If you edit a pulled file before an interrupted update is finished, SkillSync keeps your edit when the pull had already written its files. Otherwise it saves the edited skill in the same conflicts directory and finishes the pull. If a file has distinct staged and unstaged edits, sync keeps the staged version in a Git stash named `autostash`. Sync treats a deleted skill and a similar new one as separate skills so edits stay with the right one.

Conflicts in `registry.json`, `devices/` or device reports, such as two devices adding skills at once or both changing one device's assignments, are merged automatically. A merged device keeps every skill that either side assigned and drops every skill that either side unassigned. Each device's own version of its report wins. That includes changes left uncommitted by an earlier failed sync.

If an incoming change would overwrite a nested Git repository or write inside it, sync stops and names the folder. This also protects local files in a linked worktree whose original repository has moved. Move the nested checkout outside the vault before retrying. Sync checks again when it resumes an interrupted pull.

Finish or abort any merge, rebase, cherry-pick or revert in the vault before syncing. SkillSync leaves those operations alone even after you stage a resolution or run `sync --no-pull`. If a restart interrupts conflict resolution in SkillSync’s private worktree, the next sync retries in a fresh one.

`skillsync doctor` reports Git locks on the vault index, `HEAD`, packed refs, the current branch and its upstream. Finish any active Git operation first. If a crash or power loss left the lock behind, the next sync it blocks removes it and carries on. Sync does this only when the lock is at least two minutes old and no Git command that was already running then is still running. A commit left open in an editor keeps its lock, and so does any other long-running Git command on the device, even in another repository. To clear the lock sooner, confirm no process still owns it before removing it yourself.

Preview local skill adoptions, sharing, conflicts, and projection changes without pulling or writing:

```bash
skillsync sync --dry-run
```

Dry run validates the current local vault and checks the files needed to plan changes to managed copies. It skips rebuilding the registry and leaves vault metadata, assignments, target files, and Git history unchanged.

SkillSync checks every destination before applying the plan. It backs up changed skill projections in local Git metadata and restores them if the apply or a later local reconciliation step fails. Copy-mode projections track deployed contents and executable permissions.

`skillsync sync` and the background service leave these paths alone, name each one and sync everything else:

- a folder, file or link SkillSync does not manage where a skill or instructions file belongs
- a managed copy with local edits
- a skill assigned to a target this device no longer has

`skillsync sync` then exits with status 1, and other devices see this one's latest changes as pending until nothing is skipped. The report shares only a blocked flag. The affected paths stay on this device. Move or remove an unmanaged path to let the next sync fill it. Other commands skip blocked paths the same way, but a command that installs, moves or removes a skill still fails when that skill's own path is blocked. After reviewing edits in a managed copy, discard them explicitly with:

```bash
skillsync sync --discard-local-changes
```

Directory hashes include file lengths so binary content cannot be mistaken for file boundaries. Registry entries move to these hashes when a skill changes; unchanged entries keep their existing hash, as described in [Upgrade](#upgrade). The next sync refreshes unchanged copies once. Existing copy hashes are verified before replacement, preserving their recorded content and executable-permission protection. Copies predating permission tracking retain only content protection during this refresh, which applies the vault's executable bits.

Copy-mode updates, removal, and rollback support read-only skill directories, including the skill root. Deployed copies and retained backups preserve their directory modes.

Vault and copy hashes use bounded memory for large files. If a large file grows or shrinks while it is being hashed, sync stops. Retry after the file stops changing.

GitHub rejects files over 100 MB, so SkillSync stops before it commits one. A new skill with such a file is skipped and the other skills still sync. If the file is in a skill the vault already has, syncing on that device waits until you shrink the file, move it out or add it to that skill's `.gitignore`. Ignored files and files stored with Git LFS are not limited.

`status`, `list`, `installed`, and `scan` use the current skill folders with a regular `SKILL.md` to tell which skills are in the vault. Renames show up even before the next sync. These commands leave existing registry hashes alone.

`status` and `list` skip attachments. `installed` checks the contents of managed copies and their source folders for changes. `scan` still validates the vault. Run `skillsync check` to check registry hashes or `skillsync sync` to refresh them.

Sync, `installed`, `scan`, and `sync --dry-run` do not reread files that are unchanged since an earlier command. Like Git's index, SkillSync recognizes them by file identity, size, and change time, and it rereads anything changed in the last minute. Editing one file can reread the rest of that skill. It also rereads the vault before committing or pushing, and a local skill or managed copy before replacing or removing it. It keeps this record in `.git/skillsync/content-cache.json`, which is safe to delete, and starts a new one after every SkillSync update. `skillsync check` and `skillsync doctor` always read every file.

Cleanup prepares read-only directories before its first removal pass, preventing overlapping permission-error retries at the replacement path.

New backups of replaced local folders preserve nested symlinks exactly, including relative paths. Rollback preserves those link targets when restoring the folder. Backup pruning reserves the active snapshot within its ten-backup budget, even if the clock moves backward. Incomplete captures left by interrupted writes do not count toward the limit.

Sync stages a full copy before renaming it into place and creates links only at vacant paths. If a sync fails, automatic recovery checks that the deployed copy or link still matches what that sync installed before discarding it. Edits made while recovery prepares the old copy stay in place. The next sync reports a conflicting local edit as blocked.

When reconciliation fails, sync records recovery state before restoring changed projections. If restoration fails, repairing the reported error lets the next daemon cycle restore the backup before planning a new apply, without a restart.

Manual rollback saves the current projections before it starts, including any edits made after sync. If rollback is interrupted, the next apply or rollback restores those projections first. Each attempt keeps its own backup.

Projection apply holds its local lock through instruction and plugin reconciliation, scanning, and report publication, even when no projections change. Failed reconciliation restores changed projections before releasing that lease. Rollback uses the same lock. A competing live writer is refused; an abandoned writer's lock is recovered automatically before applying. Lock cleanup removes only its own lease, so concurrent recovery cannot remove a newer writer's lock. Locks from older releases remain readable, including the one-minute grace period for a writer still starting. Restart an older daemon when upgrading so all writers use the same locking protocol.

Removing a target or changing its path or mode holds the same lease from old-projection cleanup through target-state publication. This includes cleanup that leaves a shared target folder unchanged. If saving target state fails, managed projections are restored before a competing apply can proceed.

New projection backup IDs advance beyond existing valid timestamp IDs, preserving creation order if the clock moves backward or repeats a millisecond. Their timestamp-and-UUID format is unchanged. Older ambiguous history retains its recorded ordering; its true creation sequence cannot be reconstructed retroactively. `skillsync rollback` restores the newest applied backup in that order, and running it again steps back to the one before. To recover an older backup by hand, the retained backups are kept under Git's private `skillsync/transactions/backups/<device>/<backup-id>/` directory.

Restore the most recent successful local projection apply in an emergency:

```bash
skillsync rollback
```

Rollback restores files only. It does not change assignments or target settings. Folders it replaces, including copies edited after the apply, are kept in a `replaced-*` folder inside the backup, and the command prints that location.

Validate vault structure, registry hashes, JSON files, symlinks, and common credential formats without changing the vault:

```bash
skillsync check
```

`registry.json` and `vault.json` must contain objects with the supported fields. Values such as `null` or `false` fail validation.

Inspect the current configuration:

```bash
skillsync status
skillsync list
skillsync installed
skillsync installed --device workstation
```

In `skillsync list` and **Browse/install skills**, `managed: codex | local: claude` means the skill is assigned to Codex. SkillSync also detected it in Claude, where it has no assignment. Run `skillsync scan` to inspect individual folders.

On the current device, `skillsync installed` shows when sync will switch a managed skill between copy and symlink mode. If a managed copy contains local edits, it reports them before suggesting a mode change.

The background service syncs when it starts and then every 120 seconds. In between, it looks every 15 seconds for edits to the vault's files and for new commits on GitHub, and syncs right away when it finds any. A new skill in an agent's folder, or an edit to a managed copy, waits for the next full sync. It rereads local configuration before each sync, so changing the selected vault or device takes effect on the next cycle. If the updated configuration is invalid, that cycle reports an error and retries after repair. A warning that lasts, such as a broken link or a skipped folder, is logged when it first appears. It uses a macOS LaunchAgent or a Linux systemd user service.

`skillsync status` shows when this device last synced, any paths that sync skipped, and how long and why later syncs have been failing. `skillsync doctor` and the interactive menu also warn when syncs are failing.

If a sync has not finished after an hour, the service logs that, stops and is started again by macOS or systemd. A macOS bug can otherwise leave a Node.js process that has run for weeks waiting on its files forever.

For a custom interval, run `skillsync daemon --interval <seconds>`. The service looks for changes eight times per interval, but at most once every 5 seconds. The value must be positive and no greater than 2147483.647 seconds, Node's maximum timer delay. Larger values are rejected instead of overflowing into a rapid sync loop.

Registry hashes exclude untracked files ignored by Git, including filenames with Unicode characters, so local generated files do not cause repeated sync commits across devices. Tracked files still count even when an ignore rule matches them. When Git stores a skill differently from the files on disk, such as with `* text=auto`, `core.autocrlf` or accented file names on macOS, the hash describes the stored version, which is the same on every device. Copy-mode overwrite protection continues to check every deployed file, including ignored files. The first sync after upgrading may correct an existing hash once; upgrade every device to prevent older versions from restoring it.

A Mac can keep only one of two names that differ only by capitals or accents, such as `Notes.md` and `notes.md`. SkillSync does not push such a pair. It stops with an error that names both. If another device publishes one anyway, a Mac leaves its own files alone and syncs again once you rename or remove one of them. Renaming a skill folder in the vault by capitals alone has no effect on a Mac: the next sync restores its registered name.

When you add a skill from a Git source or a folder in a Git checkout, files its author committed despite an ignore rule are tracked in the vault too, so every device gets them. If a skill you added with an earlier release is missing such a file on other devices, add it again. `skillsync doctor` names the ignored files that stay on this device, apart from ones that tools regenerate, such as `node_modules`. To sync one, run `git add --force <file>` in the vault.

A skill's `SKILL.md` must not be ignored. Sync stops before publishing a skill like that, because other devices would receive a folder without it.

Verify it on macOS:

```bash
launchctl print gui/$(id -u)/dev.skillsync.daemon
tail ~/Library/Logs/skillsync.log
```

Verify it on Linux:

Add `--help` to a command, as in `skillsync target --help`, to see only its options.

```bash
systemctl --user status skillsync.service --no-pager
journalctl --user -u skillsync.service -n 20
```

A macOS service installed by 0.16.2 or older keeps no log. Run `skillsync service install` again to add one.

## Upgrade

SkillSync needs Node.js `^20.17.0 || ^22.13.0 || >=23.5.0`. Releases up to 0.14.0 accepted any Node.js 20 or newer, so check `node --version` on older devices before upgrading them. `skillsync --version` prints the installed release. Upgrade one device at a time:

1. Stop the background service so an older daemon never writes alongside the new version and its locks: `systemctl --user stop skillsync.service` on Linux, or `launchctl bootout gui/$(id -u)/dev.skillsync.daemon` on macOS.
2. Back up this device's private state, for example `cp -a ~/.skillsync/repo/.git/skillsync ~/skillsync-private-backup` for the default vault path.
3. Install the new version, then run `skillsync sync --dry-run` and `skillsync sync`.
4. Start the service again with `systemctl --user start skillsync.service` on Linux, or `skillsync service install` on macOS.

The first sync after upgrading from 0.14.0 or older moves the private device state in `.git/skillsync/local/devices/<device>.json` to version 2. Older releases refuse it with `Unsupported local device path state version: 2` and change nothing. Upgraded versions also record a newer hash format in each managed copy's `.skillsync-owned.json`. Older releases read that as a local change and refuse to sync with `Managed copy has local changes`, so rolling back also replaces managed copies from the vault. Symlink targets are not affected. To roll back:

1. With the new version still installed, run `skillsync sync` and do not continue until it succeeds. Step 4 replaces every managed copy, so any edit still sitting in a copy would be lost. If sync skips copies with `Managed copy has local changes`, move each named copy somewhere outside its target, apply its edits to the skill in the vault, then run `skillsync sync` again. Repeat until it succeeds. Never use `--discard-local-changes` in this step.
2. Stop the service and reinstall the older version.
3. Restore the backed-up `.git/skillsync` folder. Without a backup, set `"version"` in `.git/skillsync/local/devices/<device>.json` back to `1` instead.
4. Run `skillsync sync --discard-local-changes`, then `skillsync sync`, which should report no changes.
5. Start the service again.

Devices on 0.14.0 can keep sharing a vault with upgraded devices. Upgraded devices keep each unchanged skill's existing `sha256:` registry hash. A skill added or changed on an upgraded device gets a `sha256-v2:` hash, which an older device rewrites once to its own format. Upgraded devices never convert a `sha256-v2:` entry back to `sha256:`. After a 0.14.0 device rewrites one, upgraded devices keep that `sha256:` hash.

Right after an upgraded device pushes such a change, a 0.14.0 device that was pushing at the same time can fail one sync with `Registry hash is stale`. Its next cycle pulls, rewrites the entry, and succeeds.

An upgraded device trusts a `sha256:` entry while the skill's legacy hash still matches, which is the same guarantee 0.14.0 gives. That hash cannot tell a NUL byte inside a file from a boundary between two files, so a specially crafted change to files containing NUL bytes can keep an old registry hash. On upgraded devices this affects only `skillsync check` and the registry timestamp, never what gets synced or installed: skill files travel through Git, and managed copies are compared using the current hash format. A 0.14.0 device compares its own managed copies with the old format, so such a change can leave its copy stale until the skill changes again, as it could before this release.

## Command reference

```text
skillsync                 Open TUI
skillsync setup [--name skills] [--repo owner/repo|url] [--path path] [--yes]
skillsync connect <owner/repo|url> [--path path]
skillsync status
skillsync list
skillsync installed [--device id]
skillsync matrix [--edit]
skillsync instructions status
skillsync instructions profiles
skillsync instructions import [--name profile] [--from path] [--to path] [--separate]
skillsync instructions use <profile> [--device id] [--path path]
skillsync instructions use-device <source-device> [--device target-device] [--path path]
skillsync instructions fork [profile]
skillsync instructions link <path>
skillsync instructions unlink <path>
skillsync instructions enable [--profile profile] [--path path] [--from-local|--use-vault]
skillsync instructions disable [--device id]
skillsync plugins status [--agent codex|claude]
skillsync plugins profiles [--agent codex|claude]
skillsync plugins show <profile> [--agent codex|claude]
skillsync plugins import --name <profile> [--plugin plugin@marketplace] [--auto-adopt|--no-auto-adopt] [--agent codex|claude]
skillsync plugins use <profile> [--device id] [--agent codex|claude]
skillsync plugins auto-adopt <profile> <on|off> [--agent codex|claude]
skillsync plugins remove <plugin@marketplace> [--agent codex|claude]
skillsync device list
skillsync device show <id>
skillsync groups [--summary]
skillsync pack list
skillsync pack show <pack>
skillsync pack install <pack> [--target targets] [--global]
skillsync add <skill-folder-or-git-url> [--name name] [--skill name] [--list] [--target targets] [--global] [--no-install] [--conflict skip|use-vault|overwrite-vault|rename] [--as name]
skillsync import <hermes|codex|opencode> [--conflict skip|use-vault|overwrite-vault|rename] [--as name]
skillsync install <skill> [--device id] [--target targets] [--global]
skillsync uninstall <skill> [--device id] [--target targets] [--global]
skillsync delete <skill> [--yes]
skillsync target add <name> <path> [--mode symlink|copy] [--scan-path path] [--no-auto-adopt]
skillsync target remove <name>
skillsync target auto-adopt <name> <on|off>
skillsync auto-adopt [show|on|off]
skillsync share show
skillsync share set --target targets [--exclude skills] [--include-existing] [--dry-run]
skillsync share off
skillsync policy show
skillsync policy set delete-unassigned-skills <on|off>
skillsync scan [--json]
skillsync sync [--dry-run] [--no-pull] [--discard-local-changes]
skillsync rollback
skillsync check
skillsync service install
skillsync doctor
skillsync daemon [--interval seconds]
```

## Safety

- SkillSync will not silently overwrite an unmanaged local folder.
- SkillSync refuses to overwrite or remove a locally edited managed copy unless you explicitly discard the edits.
- Skill projection applies restore their previous state after a failure.
- Failed target moves or removals restore the previous private paths, device reports, assignments, and managed projections. Fix the reported write error before retrying.
- Vault checks reject symlinks, malformed JSON, stale registry entries, reserved ownership markers, and common credential formats. Pushes also check unpushed commit additions so removing a credential in a later commit does not silently publish it.
- Symlinked content outside a configured target is not auto-adopted.
- Different same-name skills require explicit conflict resolution.
- Vault imports stage and validate the replacement before moving the existing skill. Failed replacements restore the original. Explicit overwrites keep the original under Git's private `skillsync/imports/` directory, or `.skillsync-local/imports/` in a plain vault. If Git metadata is on another filesystem, imports use temporary Git-ignored staging beside the destination and copy the backup into Git metadata before saving the registry. These local backups are not indexed as skills or synced to other devices.
- Plugin sync is additive and never copies connector credentials.
- Vault deletion is explicit unless you enable the last-assignment deletion policy.
- Your skills and device configuration stay in the private GitHub vault you control.

See [CONTRIBUTING.md](CONTRIBUTING.md) to work on SkillSync itself and [SECURITY.md](SECURITY.md) to report a vulnerability.

# SkillSync invariants

The checks below call the production implementation. The proofs assume ordinary successful filesystem operations except at the explicitly injected failure points. They cover cooperating SkillSync processes on one checkout. External edits, abrupt power loss and differences between filesystems require separate evidence.

## Staged matrix saves

The editor syncs before staging, so that preflight may already publish earlier work. It holds the vault references lease from the fresh assignment comparison through the last write. Any other cooperating assignment writer finishes before the comparison or runs after this batch. Each changed cell advances its device's desired generation once, and only affected manifests and any missing reports are written.

Before the first write, a private record stores the physical vault root, Git HEAD, and each file's original and staged versions. A version is either absence or exact bytes and ordinary permission bits. After a stop between atomic writes, the completed prefix has the staged versions and the rest have their originals. While the record exists, SkillSync recovers under references before another assignment operation, pull, or Git staging. Projection planning takes its desired snapshot under references before deployment.

Recovery checks all recorded files before restoring any. A file already at its original version can be skipped. Otherwise it must match the staged version, and recovery rechecks HEAD, containment, regular-file status and the version immediately before restoring it. Each successful restore changes one staged file back to its original, so every interruption leaves each file at one of those two versions. By induction, retry after storage repair restores the entire original batch. If the initial check finds changed HEAD, a different vault root, or a file matching neither version, recovery preserves the files and the record for review. Equal bytes and permissions provide the same evidence even if someone recreated the recorded version.

Clearing the record after a complete save is the local commit point. A later Git failure leaves the complete batch for ordinary sync to publish. Git staging holds references. A separate gate serializes matrix saves with Git staging and commit, and user hooks run outside references. The argument assumes successful checkpoint writes, stable paths and cooperating writers. Concurrent manual edits, external Git commands and power loss fall outside the lease. The filesystem property checks 48 write boundaries and 110 recovery interruptions for batches of one to three files. [Filesystem recovery property](../test/matrix-assignment-recovery.test.js) · [CLI recovery and publication](../test/matrix-edit.test.js)

## Assignment changes

For a single skill, let `B` be its current set of destinations. Local targets and the global assignment are distinct elements. For an explicit, nonempty request `R`, installation yields `B ∪ R`, replacement yields `R`, and removal yields `B ∖ R`. With an empty request, installation and replacement select all configured local targets. Removal clears every destination.

The representation splits the set into a list of local targets and one global membership bit. Normalization removes duplicates and converts the legacy global spelling to that bit. Installation takes the union of the two local lists and the disjunction of the global bits. Replacement takes the requested list and bit. Removal takes the local difference and clears the global bit exactly when requested. These operations establish the formulas separately for each destination, so the result holds for any finite number of targets. This argument assumes a valid normalized device and one successful write under the references lease.

[The persisted-state test](../test/assignment-properties.test.js) runs all 192 combinations of prior state, request and operation for two local targets and the global assignment. It also checks the generation, the unrelated skill and the matrix diff after reading the manifest back.

An effective assignment change requires a strictly newer safe integer for the desired generation. No-op edits preserve the existing generation. A matrix batch checks every changed cell before writing, and vault deletion restores the skill if a device generation blocks removal. [Generation boundary](../test/assignment-generation-boundary.test.js)

### Legacy device paths

Assume cooperating writers, valid manifests, and a successful edit under the references lease. The filename determines the device ID. An effective assignment change, including removal during skill deletion, advances the desired generation once per affected device and preserves the applied generation.

If a separate report exists, the edit leaves its bytes and the private state unchanged. If only a merged legacy manifest holds the report, the edit writes the previously tracked target, scan, and instruction paths to a separate report before replacing the desired manifest. The report records the effective auto-adopt setting so the format change preserves its default. The owner can use this report to initialize its private state. Its next successful report omits the paths.

[Legacy path preservation](../test/vault-delete-assignments.test.js) · [Split reports](../test/core.test.js) · [Applied generation](../test/applied-generation.test.js)

## Cleanup eligibility

For a single inventory revision, let `N` be the registered names, `T` the keys of all devices’ target assignment maps, `G` the names in their global assignments, and `D` the names in their reported scans. For distinct ASCII names, `listUnusedSkills` returns `N ∖ (T ∪ G ∪ D)`. Assume all manifests were read successfully, and use the current scan only when its revision matches.

To see this, start with an empty set. For each device, `presentSkillNames` inserts every key of the target assignment map, every global assignment, and each nonempty reported name. Set insertion preserves existing members. By induction over devices, the final set is exactly `T ∪ G ∪ D`. Filtering registered names by nonmembership gives the result. This proves eligibility for a fixed revision. A later assignment changes the input, and a rejected push may require restoring an already swept folder.

In two Git clones, a device can gain any subset of the three references after the sweeping device enumerates unused skills. The [eight-case regression](../test/cleanup-assignment-race.test.js) checks the final registry and file contents after reconciliation, including the empty subset. It exercises one ordering of the two pushes.

## Registry publication

Before serialization, two imports of different skills could both read the same registry, create both folders and each write a snapshot containing only its own addition. Both returned success. Now the references lease covers comparison, import, registry publication and rollback. Assuming cooperating importers, the next successful import reads the preceding winner's registry. Induction over those successful imports therefore preserves the union of their skill names. Contending callers can retry a busy result. A caller which supplies its own full registry snapshot still owns its freshness.

On first use, publishing a complete temporary file with an exclusive hard link gives initialization a single decision point. A successful link publishes the default. An existing valid destination wins. Filesystems without hard links use a lease and recheck the destination before writing. This prevents an earlier missing-file observation from overwriting a later import or policy update. The tests force that interleaving and start independent processes against an empty vault. [Registry publication and first reads](../test/registry-concurrency.test.js)

## Instruction import

Let `B` be the bytes returned by the initial read of the source. Assume existing vault profiles stay unchanged while the importer holds the instructions lease. If the requested profile exists, the import proceeds exactly when its bytes equal `B`. If the requested profile is new and deduplication is enabled, the importer reuses a candidate only after comparing both its hash and its bytes to `B`. In every remaining successful case it writes `B` to a new profile. These cases exhaust profile selection, so the selected canonical Markdown has contents `B` regardless of any later edit to the input file. This argument begins at the completed read and ends at profile selection.

Previously, changing the source from different to equal bytes after the first read could make the importer accept a conflicting existing profile. Changing it back the other way could reject a legitimate match. The regression checks both edits for an explicitly requested existing profile and for duplicate discovery, then reads the deployed Markdown. [Concurrent source edits](../test/instructions-mutation-recovery.test.js)

## Backup retention

For supported fixed-width UTC timestamps, the next backup timestamp is the maximum of the current time and one millisecond beyond every recognized previous timestamp. It therefore sorts after every recognized previous timestamp, even when the clock moves backward. Exhausting the supported year range fails before creating a backup.

Let a completed backup have a valid manifest for this device and backup directory, whose file and directory payloads exist with the expected types, with state `applied`, `recovered` or `rolled-back`. Reserve one slot for the active backup. After examining the first *k* other completed backups in descending ID order, the algorithm retains exactly the first `min(k, 9)` of them. The base case retains none. Each next completed backup takes an available slot or is pruned. An unfinished capture, structurally invalid manifest, or missing or wrongly typed payload leaves the count unchanged. This type check cannot detect externally modified file contents. This proves retention of the active backup and the nine newest other completed histories when pruning succeeds. Rollback eligibility still requires `applied`.

Previously, eleven failed captures could consume all the historical slots. A successful apply then pruned the earlier good snapshot. The regression checks restorability by rolling back twice and reading both versions. A separate test interrupts a twelve-operation plan after each operation and compares the restored directory tree, bytes, permissions and link text. [Capture failures](../test/transaction-backup-retention.test.js) · [Clock changes](../test/transaction-backup-order.test.js) · [Interrupted plans](../test/transaction-roundtrip.test.js)

## Obsolete pack cleanup

Assume successful filesystem operations and no concurrent edits or renames of the files or their parent directories during cleanup. Cleanup removes a regular `packs/<name>.json` when the new pack set omits its name and its parsed manifest has the same name, the `skillsync groups` generator marker and a string array of skills. That marker is the ownership record. It removes the associated `groups/<name>.md` exactly when it is a regular file and its bytes match the current or legacy rendering of that manifest.

Both formats write their rendered strings as UTF-8. The writer and each comparison candidate encode unpaired UTF-16 surrogates as `U+FFFD`, so an untouched page with a matching manifest compares equal. Reading the page as bytes keeps invalid UTF-8 distinct from an encoded `U+FFFD`, even when both decode to the same text. Edits that differ from both candidate byte strings survive. A manually written page with either exact byte string, including an edit that recreates it, has the same content evidence as generated output. [Cleanup and legacy format tests](../test/groups.test.js)

## Directory hash framing

Consider a sorted sequence of regular files with distinct UTF-8 relative paths containing no NUL. Under the current format, a decoder can read a NUL-terminated path, an optional NUL-terminated executable mask if that format is selected, and a decimal byte count terminated by NUL. It then consumes exactly that many content bytes and one terminator. This recovers the first record and the start of the next record. Induction over the remaining records proves unique decoding for any finite such sequence. The argument concerns framing before SHA-256. Empty directories, ignored entries and filesystem names that cannot round-trip through UTF-8 fall outside this representation.

The old format omitted the byte count. For example, one file named `a` with contents `x\0b\0y` and two files named `a` and `b` containing `x` and `y` respectively yield identical legacy input bytes. Existing unchanged registry entries can retain that hash for compatibility. [Counterexample family](../test/directory-hash-framing.test.js)

## Reusing results for unchanged files

Let a remembered result be a check or hash computed from a set of files, stored with each file's relative name, device, inode, size, modification time and change time. The names and stats are taken before the read starts. A result is stored only if every change time is more than one minute older than the start of the read.

Assume a write leaves the file's change time less than one minute behind the clock, and that the clock does not move back past a stored change time. Ordinary writes set it at once. Linux can delay it for writes through a memory map until it saves the page, about 35 seconds with the default settings. A write before the read is part of the bytes read. A write after the read started has a later change time than the stored one, so the next comparison differs and the files are read again. Equal names and stats therefore mean equal contents, and the remembered result is the one a new read would give. Restoring a modification time does not hide an edit because the change time still advances. Git relies on the same evidence to decide what to stage.

The assumption can fail, for example on a filesystem that never updates change times for mapped writes, or if a folder is swapped for another and back during a read. So remembered results only decide that there is nothing to do. SkillSync clears the record and rereads the vault before committing or pushing. It rereads a local skill or managed copy before replacing or removing it. Checks of a managed copy or its backup leave results for unrelated files intact. A wrong result can delay noticing an edit but cannot publish or overwrite one. [Wrong results](../test/content-cache.test.js)

The vault check and the content hash each keep one result per skill, compared with the same directory listing. An edit reads that skill's other files again, except that the check keeps a separate result for each file over 1 MiB.

The record is keyed to the SkillSync version, so changed checks or hash formats start empty. An unreadable record counts as empty. `skillsync check` and `skillsync doctor` do not use it. [Edits, renames, links and damaged records](../test/content-cache.test.js)

## Skill source classifications

Each registered name starts as `unknown`. A member of the normalized `hyperframes` pack starts as `curated` if its name contains `hyperframes` or is `motion-graphics`, `product-launch-video` or `website-to-video`. Then each source list overwrites the registered names it contains, in `Object.entries(sources)` order after JSON parsing. After any prefix of those entries, each name holds its default or the normalized label of the last matching entry in that prefix. The aliases `user`, `mine` and `personal` normalize to `curated`, and `third-party` to `third_party`. `curated`, `generated`, `bundled`, `third_party` and `unknown` retain their spelling. Every other label becomes `unknown`. The old order let the default override a configured `unknown` for `hyperframes`.

Setting a map value for an existing key preserves the size and iteration order. The final map therefore has exactly one entry per registered name, in sorted name order. The bucket pass places each entry into exactly one bucket. Both the Markdown source headings and the CLI summary use those bucket lengths, which sum to the number of registered names. The CLI orders the buckets by the first occurrence of each source among the sorted names. [Source classification and counts](../test/groups.test.js)

## Deleting skills with equivalent Unicode spellings

In a vault containing separate composed and decomposed spellings of `café`, deletion used to take the first normalized directory match and remove the metadata for the requested spelling. On Linux those can be different skills. Deleting the same name twice could remove both folders.

While SkillSync holds the references lease, an exact directory spelling wins. For a registered or assigned skill, another listed spelling qualifies only if native lookup identifies the same directory entry by device and inode. Two independently listed entries with different identities therefore cannot be mistaken for each other. An explicit delete still accepts a single equivalent spelling for a folder without registry or assignment metadata. Automatic cleanup also checks detected and assigned spellings before removing a folder. This argument assumes stable filesystem identities and cooperating writers. [Unicode deletion properties](../test/delete-validation.test.js)

## Selecting source folders

For a discovered skill `s`, define `aliases(s)` as its declared name and folder basename. For a nonempty request set `W`, selection emits each input record whose aliases intersect `W`, in discovery order. After any prefix of the input, the matched-name set contains exactly the aliases of emitted records. Initially it is empty. Each selected record adds both aliases, and each skipped record leaves it unchanged. The final missing-name pass therefore reports exactly the requested names absent from every discovered skill, preserving the original error order and duplicates. An empty request returns the discovery list.

The same argument bounds work to one discovery pass and one request pass, assuming constant-time set operations. Previously each requested folder alias could trigger another scan through all selected records. [Selection by folder and declared name](../test/source.test.js)

## Group category summaries

Take the category label after `titleCase`. The round trip covers well-formed Unicode labels without NUL, CR or LF, stored as UTF-8, when the renderer passes the raw fragment to an HTML parser as body content. Replacing `&`, `<` and `>` in that order produces `&amp;`, `&lt;` and `&gt;` without escaping the ampersands introduced by the last two replacements.

The resulting label consists of ordinary text and complete character references. In HTML body text, each reference emits its decoded character directly into the text node. For example, `&amp;#60;` yields the literal text `&#60;`. Concatenating the decoded characters yields the normalized label and the appended count in `summary.textContent`. The old output let Chromium read `<Draft>` as a tag in `Video <Draft> & QA`. Outside the stated domain, Chromium drops the NUL in `A\0B`. [Category summary output](../test/groups.test.js)

## Plugin profiles

For one selector under a valid profile, membership requires that the selector has not been removed and either it was stored in the profile or auto-adoption found an enabled, portable installation on an assigned device. An available inspection on the local device supersedes its saved report. An empty live inventory therefore differs from an unavailable inspection.

The initial set contains the stored selectors. By induction over assignments and their installed entries, each eligible entry adds precisely its selector. All other entries leave the set unchanged. The final removal loop subtracts exactly its input set. Normalization sorts and deduplicates without changing membership. This proves the rule for any finite inventory under the provider's portability rules. Marketplace source selection and the behavior of external provider CLIs fall outside that argument. [Profile membership and provider integration tests](../test/plugins.test.js)

## Supported Node versions

The package manifest, the lockfile root and the locked prompt dependency must declare the same Node engine alternatives. A range accepts a version if any alternative accepts it, so sorting the alternatives preserves membership for every version. When npm is available, `npm query` checks seven accepted and eight rejected versions against the manifest and the locked dependency. These cover the 20.17, 22.13 and 23.5 cutoffs, Node 24 and the excluded 19 and 21 lines. The three prerelease cases are release candidates at the cutoffs, where semver's default rules and npm's install check agree. The exact comparison establishes parity under either set of rules. CI separately exercises four Node versions on two operating systems. [Package declarations](../test/cli-startup.test.js) · [CI matrix](../.github/workflows/ci.yml)

## Git recovery

A rebase started by sync must leave the user on the original branch if conflict resolution fails and Git can abort. The previous implementation aborted when the resolver declined a conflict but left HEAD detached when it threw. Both cases now use Git's abort operation. The test verifies the exact branch, commit, index, conflicted file and unrelated autostashed local edit in an actual checkout. A separate test starts a rebase outside SkillSync and checks that sync preserves its staged resolution. A local edit that conflicts with the pulled version also leaves the checkout as it was: the test compares the commit, index, edits, untracked files, stash list and live skills before and after two failed syncs. [Sync-started rebase](../test/git.test.js) · [Conflicting local edit](../test/autostash-conflict.test.js) · [User-started rebase](../test/provider-regressions.test.js)

## Historical coverage

The [historical coverage index](historical-regressions.md) maps each original fix to its current regression tests. The following families have executable properties with explicit domains. Each row names what varies and what a user should observe.

| Historical fixes | Domain checked | Observable result |
| --- | --- | --- |
| #125, #107 | Pull or rejected push and rebase, copy or symlink, three ignore configurations | Remote deletion removes the managed projection and preserves ignored local contents. [Real Git remotes](../test/remote-deletion.test.js) |
| #26, #208 | Two local detection bits and five remote reference states | Cleanup removes the skill only when the current inventory and assignments permit it. [Adoption and cleanup](../test/sync-adoption-retry.test.js) |
| #238, #235, #241 | Changed or unchanged deployment, reconciliation success or failure, competing assignment or inventory publication | The report names the deployed generation. Rollback cannot overwrite a newer apply. [Generation](../test/applied-generation.test.js), [apply overlap](../test/sync-rollback-overlap.test.js), [publication races](../test/cleanup-reference-concurrency.test.js) |
| #155, #137 | Plain vault and multiple Git layouts, failures at backup and state writes, old or replaced directories on retry | Recovery preserves the original contents or leaves them available for a retry. [Vault deletion](../test/vault-delete-recovery.test.js), [remote deletion](../test/remote-deletion.test.js) |
| #115, #197 | Projection mode, scan and target aliases, duplicate paths and legacy baselines | All local paths are remembered and only newly eligible personal skills are adopted. [Auto-adoption](../test/auto-adoption.test.js) |
| #268 | Both lock formats, live and earlier process identities, Linux boot and process start identifiers when available | Live owners retain the lease. Stale owners can be replaced. [Lease ownership](../test/lease-stale-owner.test.js) |
| #274, #273 | Relative and absolute symlink chains up to depth four, pairs of target modes and root relationships | Saving keeps links intact. Rejected target changes preserve the previous configuration. [Config links](../test/config-symlink.test.js), [target planning](../test/core.test.js) |
| #226, #250 | Binary partitions with embedded NUL bytes, executable and content-only hashing | Previously ambiguous regular-file boundaries produce distinct framed inputs. An unchanged legacy registry entry keeps its old hash. [Framing](../test/directory-hash-framing.test.js), [compatibility](../test/registry-legacy-compat.test.js) |
| #179, #181, #204, 72e78e6 | All 64 availability and selection pairs over three skills, malformed config field types, duplicate names | Pack files and relative links match the intersection. Invalid input preserves existing documents. Listing leaves the vault unchanged. [Group generation](../test/groups.test.js), [listing](../test/pack-list.test.js) |
| #248, #255, #259, #261 | Missing operands, repeated option spellings, destination subsets, implicit and explicit subcommands | Invalid commands preserve the vault. Equivalent valid spellings produce the same assignments. [Argument validation](../test/cli-arguments.test.js), [real CLI](../test/cli.test.js) |
| #213, #262, #263, e8d004a | Timer boundaries, combinations of Git and GitHub CLI availability and authentication, repository spellings | Invalid timers, missing prerequisites and public repositories are rejected. [CLI](../test/cli.test.js) |
| #48, #157 | Zero through twenty transient or permanent launchd failures, all ordered pairs of five PATH entry kinds | Retry only while launchd is busy. Select the first runnable executable. [Service behavior](../test/service.test.js) |
| fafb3f5, bbbcee1, 8614ffa | Existing or owned vault or cancelled setup, detected and managed skill counts, first idle daemon tick | Setup follows the selected path, counts reflect distinct skills, and both Git heads stay unchanged on idle restart. [CLI](../test/cli.test.js) |
| #177, #194, #64 | Inherited and login-only executable locations, equivalent add requests, combinations of provider package versions, authentication policy and bundled plugins | Tool detection follows the inherited environment. Repeated adds leave Git history intact. Provider-only metadata changes preserve the durable report. [Executable lookup](../test/command-exists.test.js), [repeated adds](../test/repeated-add.test.js), [plugins](../test/plugins.test.js) |
| #195 | Every single byte split of a string containing one-, two-, three- and four-byte UTF-8 characters, with two exit statuses | Captured stdout and stderr preserve the original bytes as text on success and failure. [Child processes](../test/subprocess-utf8.test.js) |

Several different faults can share a fix commit. The historical index records where those faults still have individual regression examples. CI exercises the supported Node and operating system combinations. Power loss during storage writes and arbitrary schedules between Git, other processes and the filesystem remain outside these proofs.

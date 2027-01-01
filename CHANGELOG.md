# Changelog

## [0.19.25](https://github.com/AksharP5/skillsync/compare/v0.19.24...v0.19.25) (2027-01-01)


### Bug Fixes

* finish a sync when a skill is edited while it runs ([#555](https://github.com/AksharP5/skillsync/issues/555)) ([2cd0727](https://github.com/AksharP5/skillsync/commit/2cd0727ee3ebe04c1efdee3f831317668c831fa5))


### Performance Improvements

* share edits between devices in seconds instead of minutes ([#556](https://github.com/AksharP5/skillsync/issues/556)) ([9162bb7](https://github.com/AksharP5/skillsync/commit/9162bb7510ddeb702965e4533438e8cf3c25f80a))

## [0.19.24](https://github.com/AksharP5/skillsync/compare/v0.19.23...v0.19.24) (2027-01-01)


### Bug Fixes

* clean up a private checkout that Git never finished creating ([#552](https://github.com/AksharP5/skillsync/issues/552)) ([210eb51](https://github.com/AksharP5/skillsync/commit/210eb51dc26ac0541a20c86ba999412016176cdb))
* finish an interrupted pull when a pulled file was edited since ([#553](https://github.com/AksharP5/skillsync/issues/553)) ([b0ffefc](https://github.com/AksharP5/skillsync/commit/b0ffefc6634407d754f9a563e92a1bf844f881df))
* keep adopting a new skill when a sync is killed while linking it ([#551](https://github.com/AksharP5/skillsync/issues/551)) ([93859d9](https://github.com/AksharP5/skillsync/commit/93859d987c1516231bc8c23f9bfd8ca1bea3d939))
* keep the vault readable after a power cut ([#548](https://github.com/AksharP5/skillsync/issues/548)) ([d410b31](https://github.com/AksharP5/skillsync/commit/d410b3123bfc605e77e1f92ecb9507d551009ff4))
* recover when a sync is killed while preparing a pull ([#549](https://github.com/AksharP5/skillsync/issues/549)) ([ef5828d](https://github.com/AksharP5/skillsync/commit/ef5828d8415aaa7b6e0508f7f31e67ae7ef7da15))
* say which branch or file stops a sync ([#547](https://github.com/AksharP5/skillsync/issues/547)) ([e393473](https://github.com/AksharP5/skillsync/commit/e393473333db02610ad2bd5d2f045f15cd109b66))

## [0.19.23](https://github.com/AksharP5/skillsync/compare/v0.19.22...v0.19.23) (2027-01-01)


### Bug Fixes

* keep syncing when a new skill contains a file SkillSync cannot read ([#545](https://github.com/AksharP5/skillsync/issues/545)) ([29fd340](https://github.com/AksharP5/skillsync/commit/29fd340b737e1a47d6c011dc89acfb08ba922952))
* keep syncing when Git cannot sign a commit or checks line endings strictly ([#542](https://github.com/AksharP5/skillsync/issues/542)) ([db48c90](https://github.com/AksharP5/skillsync/commit/db48c90ba51062302f04ecc3733462d2650a827f))
* stop a slow Codex from freezing one sync every day ([#541](https://github.com/AksharP5/skillsync/issues/541)) ([f012093](https://github.com/AksharP5/skillsync/commit/f0120939c13944c05dde8a1a22d874cb295c138d))
* stop one large file from blocking every later sync ([#544](https://github.com/AksharP5/skillsync/issues/544)) ([c9096c0](https://github.com/AksharP5/skillsync/commit/c9096c0dbac897f78a7b0e4a8023ab0ceb3e24b2))
* sync when a folder inside a skill becomes a file ([#546](https://github.com/AksharP5/skillsync/issues/546)) ([51eb3c9](https://github.com/AksharP5/skillsync/commit/51eb3c9ef4866cc90b3b0ffa5d0c0d6f9169df0a))

## [0.19.22](https://github.com/AksharP5/skillsync/compare/v0.19.21...v0.19.22) (2027-01-01)


### Bug Fixes

* keep the vault's Git index readable and rejected files out of it ([#539](https://github.com/AksharP5/skillsync/issues/539)) ([24998d1](https://github.com/AksharP5/skillsync/commit/24998d1c2ca7e6b9596c54103c5e767242d26416))
* push only to the vault repository and retry a failed first push ([#537](https://github.com/AksharP5/skillsync/issues/537)) ([64dad1f](https://github.com/AksharP5/skillsync/commit/64dad1f6168fe971d55e38d51296da377b81ba33))
* recover when a full disk or crash cuts a synced file short ([#536](https://github.com/AksharP5/skillsync/issues/536)) ([73fc667](https://github.com/AksharP5/skillsync/commit/73fc667d7ac832cbd9329ee235b45bb5b3f0ff7f))
* stop endless syncs and lost files when names differ only by capitals or accents ([#540](https://github.com/AksharP5/skillsync/issues/540)) ([b40a930](https://github.com/AksharP5/skillsync/commit/b40a930c26f2ce7f3c8c7d460bfebcf199a39351))

## [0.19.21](https://github.com/AksharP5/skillsync/compare/v0.19.20...v0.19.21) (2027-01-01)


### Bug Fixes

* let the first device connect to an empty repository ([#534](https://github.com/AksharP5/skillsync/issues/534)) ([59c0a45](https://github.com/AksharP5/skillsync/commit/59c0a45e1950ea0bbfcd9d2deb74769df16f0d19))
* stop devices from re-syncing the same skill when Git stores it differently ([#533](https://github.com/AksharP5/skillsync/issues/533)) ([c16e250](https://github.com/AksharP5/skillsync/commit/c16e250f1e2fb51884c60fc9c6c2c2777c8dca71))

## [0.19.20](https://github.com/AksharP5/skillsync/compare/v0.19.19...v0.19.20) (2026-12-30)


### Bug Fixes

* finish an interrupted pull before changing the vault ([#531](https://github.com/AksharP5/skillsync/issues/531)) ([58a6bc7](https://github.com/AksharP5/skillsync/commit/58a6bc7562b7ade46185afe396c91921c26da9eb))
* recover automatically when a crash leaves the vault locked ([#530](https://github.com/AksharP5/skillsync/issues/530)) ([fe2a32b](https://github.com/AksharP5/skillsync/commit/fe2a32be20612e37a23259524ad26744a0d5cad6))

## [0.19.19](https://github.com/AksharP5/skillsync/compare/v0.19.18...v0.19.19) (2026-12-29)


### Bug Fixes

* cancel skill adds when Esc is pressed at the target picker ([#523](https://github.com/AksharP5/skillsync/issues/523)) ([299f532](https://github.com/AksharP5/skillsync/commit/299f532c937972c549e0ebd732cfb126b08598a4))
* keep stale device menus from overwriting newer skill assignments ([#528](https://github.com/AksharP5/skillsync/issues/528)) ([8905dc9](https://github.com/AksharP5/skillsync/commit/8905dc9c715e33f6ad31a7291be4d2a8794245b4))
* let Esc cancel confirmation prompts without applying changes ([#526](https://github.com/AksharP5/skillsync/issues/526)) ([0015cee](https://github.com/AksharP5/skillsync/commit/0015ceeb03b1c4afb3b1021f6df86516a4b83aa9))


### Performance Improvements

* open menus without scanning every vault file ([#524](https://github.com/AksharP5/skillsync/issues/524)) ([fd0cda9](https://github.com/AksharP5/skillsync/commit/fd0cda9b94e04ad2e9a8f97cafd47091231b3b6c))
* resolve target folders once when importing local skills ([#527](https://github.com/AksharP5/skillsync/issues/527)) ([ff20ff4](https://github.com/AksharP5/skillsync/commit/ff20ff4aaa1cb8aaa1e92cdbe689d904584fe407))

## [0.19.18](https://github.com/AksharP5/skillsync/compare/v0.19.17...v0.19.18) (2026-12-29)


### Bug Fixes

* check saved assignments before announcing matrix cleanup ([#521](https://github.com/AksharP5/skillsync/issues/521)) ([36c0c87](https://github.com/AksharP5/skillsync/commit/36c0c878a5fb5a8a481517120ab0b455708b1eb7))
* keep installed skill labels and paths on the same assignment ([#518](https://github.com/AksharP5/skillsync/issues/518)) ([c1ecc46](https://github.com/AksharP5/skillsync/commit/c1ecc46b1662847cebd857d836fce142c47bafc2))
* let Skill matrix and Devices recover registry conflicts ([#517](https://github.com/AksharP5/skillsync/issues/517)) ([cffa53c](https://github.com/AksharP5/skillsync/commit/cffa53c4ea2e5398fbbfbd7c18b5b9da2ffb8803))


### Performance Improvements

* print the skill list together and skip sorting unused paths ([#519](https://github.com/AksharP5/skillsync/issues/519)) ([c20d688](https://github.com/AksharP5/skillsync/commit/c20d6883b1e4868eeff69c68778e031ee1185fb3))

## [0.19.17](https://github.com/AksharP5/skillsync/compare/v0.19.16...v0.19.17) (2026-12-29)


### Bug Fixes

* let Sync now recover a conflicted skill registry ([#516](https://github.com/AksharP5/skillsync/issues/516)) ([54cb2b5](https://github.com/AksharP5/skillsync/commit/54cb2b5163482caf117bd58b518b99a7bbd2e7c5))
* preserve staged drafts when restoring a skill after cleanup ([#513](https://github.com/AksharP5/skillsync/issues/513)) ([b4d1425](https://github.com/AksharP5/skillsync/commit/b4d142532d5fc3283cd5d244b3483678f8e5feb1))
* restore assigned instruction profiles before a no-pull retry pushes ([#511](https://github.com/AksharP5/skillsync/issues/511)) ([ac9d0bc](https://github.com/AksharP5/skillsync/commit/ac9d0bccad4ea20a7cc2fbd8a35c142dbf3bf6e9))


### Performance Improvements

* check folder ownership when you select skills in the menu ([#514](https://github.com/AksharP5/skillsync/issues/514)) ([71b9e0a](https://github.com/AksharP5/skillsync/commit/71b9e0a1121150fcd63554659d140e65c0927614))
* walk unchanged skill folders once when refreshing the registry ([#515](https://github.com/AksharP5/skillsync/issues/515)) ([f17fce2](https://github.com/AksharP5/skillsync/commit/f17fce20c8bce0c88db2ebbf8e3ef90c2469fe9b))

## [0.19.16](https://github.com/AksharP5/skillsync/compare/v0.19.15...v0.19.16) (2026-12-29)


### Bug Fixes

* keep cleanup recoverable when Git cannot confirm a push ([#506](https://github.com/AksharP5/skillsync/issues/506)) ([d14045f](https://github.com/AksharP5/skillsync/commit/d14045f02ee9f4fc6fdcb2231d72effb1aac01be))


### Performance Improvements

* check pending plugin reports and instruction assignments in one Git batch ([#507](https://github.com/AksharP5/skillsync/issues/507)) ([713524d](https://github.com/AksharP5/skillsync/commit/713524d6f23ef0b19d52df61cc6465a8b37ed62c))
* check small skill files while hashing them ([#509](https://github.com/AksharP5/skillsync/issues/509)) ([4ea93d2](https://github.com/AksharP5/skillsync/commit/4ea93d2a7a5b81400710d45914233a7b44786642))
* reuse shortcut and copy checks in scan reports ([#508](https://github.com/AksharP5/skillsync/issues/508)) ([38888e6](https://github.com/AksharP5/skillsync/commit/38888e68d1b96a396138cf7a454d58d33168d4c7))

## [0.19.15](https://github.com/AksharP5/skillsync/compare/v0.19.14...v0.19.15) (2026-12-27)


### Performance Improvements

* refresh selected skills together when they share destinations ([#504](https://github.com/AksharP5/skillsync/issues/504)) ([5bfafa2](https://github.com/AksharP5/skillsync/commit/5bfafa20e7732c14d381cd7405e3d3f13c950f81))
* save managed skill removals once per menu selection ([#503](https://github.com/AksharP5/skillsync/issues/503)) ([3370033](https://github.com/AksharP5/skillsync/commit/3370033bbf9e67766e1391128c732c97d780d084))

## [0.19.14](https://github.com/AksharP5/skillsync/compare/v0.19.13...v0.19.14) (2026-12-27)


### Bug Fixes

* restore complete skills after interrupted cleanup ([#501](https://github.com/AksharP5/skillsync/issues/501)) ([a25c4ed](https://github.com/AksharP5/skillsync/commit/a25c4edd71571bacb799452a3bda6be0f2251b69))

## [0.19.13](https://github.com/AksharP5/skillsync/compare/v0.19.12...v0.19.13) (2026-12-27)


### Performance Improvements

* speed up automatic cleanup of unused skills ([#498](https://github.com/AksharP5/skillsync/issues/498)) ([cd162f0](https://github.com/AksharP5/skillsync/commit/cd162f05ad3da00f489f72e0b54d5a276f3121e6))

## [0.19.12](https://github.com/AksharP5/skillsync/compare/v0.19.11...v0.19.12) (2026-12-27)


### Performance Improvements

* speed up sync after bulk skill deletions ([#496](https://github.com/AksharP5/skillsync/issues/496)) ([f214d01](https://github.com/AksharP5/skillsync/commit/f214d012b3e48e184e72eb60994b79fdc5979faf))

## [0.19.11](https://github.com/AksharP5/skillsync/compare/v0.19.10...v0.19.11) (2026-12-27)


### Performance Improvements

* skip redundant filesystem checks for working skill shortcuts ([#494](https://github.com/AksharP5/skillsync/issues/494)) ([2b71fe3](https://github.com/AksharP5/skillsync/commit/2b71fe3a8c8fc81c76e3aff904dc9b3b5b8c3677))

## [0.19.10](https://github.com/AksharP5/skillsync/compare/v0.19.9...v0.19.10) (2026-12-27)


### Performance Improvements

* cut installed report time by 16% for 2,500 shortcuts ([#492](https://github.com/AksharP5/skillsync/issues/492)) ([2c21bf1](https://github.com/AksharP5/skillsync/commit/2c21bf13402cf9b12c50b905d88f57b3111dcee6))

## [0.19.9](https://github.com/AksharP5/skillsync/compare/v0.19.8...v0.19.9) (2026-12-27)


### Bug Fixes

* keep cleanup from deleting a skill during installation ([#490](https://github.com/AksharP5/skillsync/issues/490)) ([061c729](https://github.com/AksharP5/skillsync/commit/061c7290aba1ea1c215bddb6122538b54d80db13))

## [0.19.8](https://github.com/AksharP5/skillsync/compare/v0.19.7...v0.19.8) (2026-12-27)


### Performance Improvements

* remember plugin lists refreshed by status ([#487](https://github.com/AksharP5/skillsync/issues/487)) ([cf559ec](https://github.com/AksharP5/skillsync/commit/cf559ec746227f73ae522bf973ef0a33f8a5a243))
* skip redundant Git lookups during skill imports ([#488](https://github.com/AksharP5/skillsync/issues/488)) ([8e675d0](https://github.com/AksharP5/skillsync/commit/8e675d0866162a4a0cd9c9b70f2cee12f3a62e6e))

## [0.19.7](https://github.com/AksharP5/skillsync/compare/v0.19.6...v0.19.7) (2026-12-27)


### Bug Fixes

* install skills another device just added without syncing first ([#486](https://github.com/AksharP5/skillsync/issues/486)) ([6cc2747](https://github.com/AksharP5/skillsync/commit/6cc2747ac7d8f3935d9c8a06b8649f318e9e8e1e))


### Performance Improvements

* show plugin status without waiting for a slow agent ([#484](https://github.com/AksharP5/skillsync/issues/484)) ([80a2ac5](https://github.com/AksharP5/skillsync/commit/80a2ac5219c409416988c2bf2b8bd100341ef4a3))

## [0.19.6](https://github.com/AksharP5/skillsync/compare/v0.19.5...v0.19.6) (2026-12-26)


### Bug Fixes

* keep syncing after deleting a skill another device added a file to ([#481](https://github.com/AksharP5/skillsync/issues/481)) ([7afd825](https://github.com/AksharP5/skillsync/commit/7afd825cca625ce9d80428065565832e38a293e4))


### Performance Improvements

* cut no-op sync time by 23% on a 500-skill vault ([#483](https://github.com/AksharP5/skillsync/issues/483)) ([d160be6](https://github.com/AksharP5/skillsync/commit/d160be6ce61633b1d3dc800a45e51f3697dedfcf))

## [0.19.5](https://github.com/AksharP5/skillsync/compare/v0.19.4...v0.19.5) (2026-12-26)


### Performance Improvements

* skip rebuilding the registry during sync previews ([#479](https://github.com/AksharP5/skillsync/issues/479)) ([d21fea1](https://github.com/AksharP5/skillsync/commit/d21fea12c3f24c57c314f2208ccbbbdbe06f4b54))

## [0.19.4](https://github.com/AksharP5/skillsync/compare/v0.19.3...v0.19.4) (2026-12-26)


### Bug Fixes

* distinguish local copies from assigned targets in skill lists ([#472](https://github.com/AksharP5/skillsync/issues/472)) ([974650a](https://github.com/AksharP5/skillsync/commit/974650a3eeb6382d8256dfe5559d523db4208e50))
* let the daemon finish its first cycle when another sync is running ([#477](https://github.com/AksharP5/skillsync/issues/477)) ([3d47411](https://github.com/AksharP5/skillsync/commit/3d474117b0d1387c2c2783a4cbb53345ee3e4d7a))
* show current vault membership without rewriting the registry ([#471](https://github.com/AksharP5/skillsync/issues/471)) ([adf3255](https://github.com/AksharP5/skillsync/commit/adf3255239ad4df85447aee05ae8bc26b2127302))
* skip repair warnings for broken links sync will remove or replace ([#475](https://github.com/AksharP5/skillsync/issues/475)) ([e8ccd55](https://github.com/AksharP5/skillsync/commit/e8ccd557a26fc1764042367b1faca5973988e1bf))


### Performance Improvements

* avoid temporary files while waiting for a busy vault ([#478](https://github.com/AksharP5/skillsync/issues/478)) ([0065977](https://github.com/AksharP5/skillsync/commit/00659778bd167755cd888a103d7a5ffd4ea57848))
* open the main menu before scanning the vault ([#473](https://github.com/AksharP5/skillsync/issues/473)) ([cccbab7](https://github.com/AksharP5/skillsync/commit/cccbab77d16b7771afdfeb04651077bb49268b53))
* recheck edited copies without rereading unrelated skills ([#476](https://github.com/AksharP5/skillsync/issues/476)) ([adc8397](https://github.com/AksharP5/skillsync/commit/adc8397fe171b2c5a455b196fae42c955c54e3d4))

## [0.19.3](https://github.com/AksharP5/skillsync/compare/v0.19.2...v0.19.3) (2026-12-26)


### Bug Fixes

* show one device without loading every other report ([#470](https://github.com/AksharP5/skillsync/issues/470)) ([b395622](https://github.com/AksharP5/skillsync/commit/b395622dc95c54cfc457d1e8398820ac68136466))
* sync new vault files even when Git status hides them ([#466](https://github.com/AksharP5/skillsync/issues/466)) ([2e5522d](https://github.com/AksharP5/skillsync/commit/2e5522ddbaaee6e14964f1a4b7afe19ac97852fd))


### Performance Improvements

* avoid validating each skill twice at the start of sync ([#468](https://github.com/AksharP5/skillsync/issues/468)) ([4b2025c](https://github.com/AksharP5/skillsync/commit/4b2025c5addb74159b2f5f02932d7cf2f13c49ce))
* skip long skill bodies when reading names ([#467](https://github.com/AksharP5/skillsync/issues/467)) ([7418c44](https://github.com/AksharP5/skillsync/commit/7418c44e0d6fa765bf16f4224c2a062a5b945584))

## [0.19.2](https://github.com/AksharP5/skillsync/compare/v0.19.1...v0.19.2) (2026-12-26)


### Bug Fixes

* keep interrupted syncs recoverable when folder names decode alike ([#461](https://github.com/AksharP5/skillsync/issues/461)) ([ebe1dd9](https://github.com/AksharP5/skillsync/commit/ebe1dd91182bb528bf219b82935b320ee496cece))
* keep skills created while auto-adoption was off local ([#463](https://github.com/AksharP5/skillsync/issues/463)) ([7e65758](https://github.com/AksharP5/skillsync/commit/7e65758521cca29a9cbc12dd82b4d2918ad73cd3))
* report one outcome when two agents adopt the same skill ([#464](https://github.com/AksharP5/skillsync/issues/464)) ([b8f3687](https://github.com/AksharP5/skillsync/commit/b8f368794a85eb085205eafa76d56f66fd7c4ba2))


### Performance Improvements

* avoid creating existing vault directories on every import ([#462](https://github.com/AksharP5/skillsync/issues/462)) ([986747d](https://github.com/AksharP5/skillsync/commit/986747de0cd392bfc9b909b405034e9e1d41672a))
* skip Git lookups for removed skills with no local files ([#459](https://github.com/AksharP5/skillsync/issues/459)) ([e8b2642](https://github.com/AksharP5/skillsync/commit/e8b26421fb1687929c992d85c257c1fd1ca74162))
* speed up scans and syncs for local skill collections ([#458](https://github.com/AksharP5/skillsync/issues/458)) ([6f48a80](https://github.com/AksharP5/skillsync/commit/6f48a808c7ae79e73f43bfb676f8dacab01b5965))

## [0.19.1](https://github.com/AksharP5/skillsync/compare/v0.19.0...v0.19.1) (2026-12-26)


### Bug Fixes

* accept shortcuts that already reach the assigned skill ([#441](https://github.com/AksharP5/skillsync/issues/441)) ([08b2e1a](https://github.com/AksharP5/skillsync/commit/08b2e1ae8d69ceb037c54be3479a0c8b16e54576))
* avoid false conflict backups after an interrupted checkout ([#445](https://github.com/AksharP5/skillsync/issues/445)) ([e071658](https://github.com/AksharP5/skillsync/commit/e0716589eeda3d77d2f03c3a313a5f766b615aea))
* back up ignored files that appear during a pull or before recovery ([#432](https://github.com/AksharP5/skillsync/issues/432)) ([5885dec](https://github.com/AksharP5/skillsync/commit/5885decd921b2eac15ad59ae405812171b555d95))
* check for overlapping targets before adopting a skill ([#448](https://github.com/AksharP5/skillsync/issues/448)) ([05703f0](https://github.com/AksharP5/skillsync/commit/05703f02d5a87a9cc804dc550b5bddd56c0b99ce))
* import large skill collections without running out of file handles ([#428](https://github.com/AksharP5/skillsync/issues/428)) ([f52ef60](https://github.com/AksharP5/skillsync/commit/f52ef60221fceab4576f818538601f5669cc646f))
* keep assigned shortcuts working through directory links ([#452](https://github.com/AksharP5/skillsync/issues/452)) ([3ed125e](https://github.com/AksharP5/skillsync/commit/3ed125ea510be479d430d5f0ed9635c2495962d4))
* keep assigned shortcuts working when removing another target ([#447](https://github.com/AksharP5/skillsync/issues/447)) ([4f8728f](https://github.com/AksharP5/skillsync/commit/4f8728fa0f9098e6758f614e18f789f3f9f4ec92))
* keep Hermes scanning its parent folder when editing target settings ([#433](https://github.com/AksharP5/skillsync/issues/433)) ([eec66f9](https://github.com/AksharP5/skillsync/commit/eec66f9164cfaeabde6506a6d52fca7aa27cff44))
* keep shortcuts that point to another agent's link ([#426](https://github.com/AksharP5/skillsync/issues/426)) ([7443113](https://github.com/AksharP5/skillsync/commit/7443113ce7d7f9224239b259c08ff8a3ddbb0d8b))
* keep staged folder replacements across unrelated pulls ([#431](https://github.com/AksharP5/skillsync/issues/431)) ([15524b9](https://github.com/AksharP5/skillsync/commit/15524b9a61c6e3e8b80a601e5d6710a7970e7f19))
* keep untracked files unstaged when a pull replaces a file with a folder ([#442](https://github.com/AksharP5/skillsync/issues/442)) ([542a863](https://github.com/AksharP5/skillsync/commit/542a863fc331d23a530436f837328b842c948fd9))
* let users remove or move a target with a broken folder ([#450](https://github.com/AksharP5/skillsync/issues/450)) ([3037285](https://github.com/AksharP5/skillsync/commit/3037285e1b63d1b72f7d975a1d27cc891593bebd))
* preserve assigned shortcuts through directory aliases and other skills ([#454](https://github.com/AksharP5/skillsync/issues/454)) ([1a819ab](https://github.com/AksharP5/skillsync/commit/1a819ab06daca6c2a001c987e9f248dc36745f19))
* preserve edits made while a failed sync restores skills ([#434](https://github.com/AksharP5/skillsync/issues/434)) ([467b7f5](https://github.com/AksharP5/skillsync/commit/467b7f519170fef729b10036bc214676d1cab2e9))
* preserve the last inventory when a target folder is a broken link ([#437](https://github.com/AksharP5/skillsync/issues/437)) ([f6f95fc](https://github.com/AksharP5/skillsync/commit/f6f95fc960b3dbdaf5449cb8614edb814c7f50e1))
* preview automatic skill adoption and sharing before sync ([#439](https://github.com/AksharP5/skillsync/issues/439)) ([fd188c6](https://github.com/AksharP5/skillsync/commit/fd188c666e1e56fb5af40eb3982365e785f0b3bb))
* protect nested Git checkouts hidden by the temporary index ([#451](https://github.com/AksharP5/skillsync/issues/451)) ([3feaaeb](https://github.com/AksharP5/skillsync/commit/3feaaeb681f3fefa66404abfe84951894ecafbdc))
* protect nested worktrees even if the original repository moved ([#455](https://github.com/AksharP5/skillsync/issues/455)) ([0e83346](https://github.com/AksharP5/skillsync/commit/0e83346e0ba5bf390e6a5aaa1944e5f9f9f0bc03))
* recover an interrupted sync before removing one of its targets ([#430](https://github.com/AksharP5/skillsync/issues/430)) ([9757c0a](https://github.com/AksharP5/skillsync/commit/9757c0a6c1392d37626dc62ccd01e3c5e178c09f))
* resume interrupted pulls beside unrelated Git checkouts ([#453](https://github.com/AksharP5/skillsync/issues/453)) ([611f951](https://github.com/AksharP5/skillsync/commit/611f951d8b00e488f87049c5165d5d5eadb2acca))
* save local edits before a resumed pull replaces a folder ([#456](https://github.com/AksharP5/skillsync/issues/456)) ([c040c8e](https://github.com/AksharP5/skillsync/commit/c040c8e463a9304f917be6fa52ab80dc46d4484f))
* stop before pulling over a nested Git repository ([#444](https://github.com/AksharP5/skillsync/issues/444)) ([c595b42](https://github.com/AksharP5/skillsync/commit/c595b42825391417ac6cb4a015e69248d59175e4))


### Performance Improvements

* cut the time to check and sync skills with small files ([#425](https://github.com/AksharP5/skillsync/issues/425)) ([b992f42](https://github.com/AksharP5/skillsync/commit/b992f427128af73ad8346531bf4e56efe3992311))
* list skills without scanning every attachment ([#440](https://github.com/AksharP5/skillsync/issues/440)) ([597f6a2](https://github.com/AksharP5/skillsync/commit/597f6a23107afbe2e1641af5ee6cd4aa18130e2d))
* skip unrelated ignored files when importing a skill ([#429](https://github.com/AksharP5/skillsync/issues/429)) ([da9b874](https://github.com/AksharP5/skillsync/commit/da9b874533159f24d30a6a01f02656392ba10ecc))

## [0.19.0](https://github.com/AksharP5/skillsync/compare/v0.18.0...v0.19.0) (2026-12-26)


### Features

* keep syncing everything else when two devices edit the same skill ([#408](https://github.com/AksharP5/skillsync/issues/408)) ([b249d2b](https://github.com/AksharP5/skillsync/commit/b249d2b204b771d13a7aa5f003e7202dd6792ed2))


### Bug Fixes

* check every skill in an import before changing anything ([#416](https://github.com/AksharP5/skillsync/issues/416)) ([9730dd0](https://github.com/AksharP5/skillsync/commit/9730dd04fb9d2df11d7ba3da24720d5296364675))
* keep edits made to deployed copies while sync is replacing them ([#410](https://github.com/AksharP5/skillsync/issues/410)) ([1c70a78](https://github.com/AksharP5/skillsync/commit/1c70a78c243a777573892f4910440ba6bea21f05))
* keep marketplace credentials out of the vault and match plugins to their repository ([#419](https://github.com/AksharP5/skillsync/issues/419)) ([71588e2](https://github.com/AksharP5/skillsync/commit/71588e2c988c9e770d5277061e0a64e7a604649e))
* keep menu actions on the vault shown and recheck folders before uninstalling ([#415](https://github.com/AksharP5/skillsync/issues/415)) ([858d5e9](https://github.com/AksharP5/skillsync/commit/858d5e9d7e0ad0aae344acdb735736911575c1f4))
* keep staged edits and assignments when recovering from a conflict ([#409](https://github.com/AksharP5/skillsync/issues/409)) ([038d75b](https://github.com/AksharP5/skillsync/commit/038d75bd4b0f726669e1092f62cb26e0b7a6d0d7))
* keep your own shortcuts to vault skills when syncing ([#411](https://github.com/AksharP5/skillsync/issues/411)) ([5de5e44](https://github.com/AksharP5/skillsync/commit/5de5e44023c22e283d4717aa9200836733a31627))
* replace generated group files instead of writing through hard links ([#417](https://github.com/AksharP5/skillsync/issues/417)) ([ed168d2](https://github.com/AksharP5/skillsync/commit/ed168d206fc1595778685613f52022038b9ecc2e))
* replace only the instruction files a command names, and never leave one missing ([#420](https://github.com/AksharP5/skillsync/issues/420)) ([083d6c2](https://github.com/AksharP5/skillsync/commit/083d6c2a3898e0221b50ecb25b19f52dc307d04a))
* report skills assigned to a removed target instead of calling them applied ([#412](https://github.com/AksharP5/skillsync/issues/412)) ([505788f](https://github.com/AksharP5/skillsync/commit/505788fde73cbf96dffce99c49bcc6b565f24ac3))
* report when the background service stops right after it starts ([#421](https://github.com/AksharP5/skillsync/issues/421)) ([5c1a56a](https://github.com/AksharP5/skillsync/commit/5c1a56a18ce5d91c091e1322270dbd423e38de21))
* show Git locks in doctor and leave active commits alone ([#413](https://github.com/AksharP5/skillsync/issues/413)) ([b97fe50](https://github.com/AksharP5/skillsync/commit/b97fe50f8c6e31cd374520d6f1e996068e4343ca))
* stop vault add and delete from touching files that are not skills ([#414](https://github.com/AksharP5/skillsync/issues/414)) ([d0ab60d](https://github.com/AksharP5/skillsync/commit/d0ab60d1686b32ee112ed1bbc389f65f598010d4))
* tell long skill names apart in the matrix and refuse commas in target names ([#418](https://github.com/AksharP5/skillsync/issues/418)) ([afc31f4](https://github.com/AksharP5/skillsync/commit/afc31f41b24df41d2c1e166a2a95794fcc5e0f58))

## [0.18.0](https://github.com/AksharP5/skillsync/compare/v0.17.2...v0.18.0) (2026-12-25)


### Features

* name skill files that never reach other devices in doctor ([#407](https://github.com/AksharP5/skillsync/issues/407)) ([ce6398b](https://github.com/AksharP5/skillsync/commit/ce6398b56604026cf6a0c082e7071074f2062b80))
* show one command's usage with --help ([#406](https://github.com/AksharP5/skillsync/issues/406)) ([63edaf9](https://github.com/AksharP5/skillsync/commit/63edaf9af8d6a373f1652765a8200f34c3bf8003))


### Bug Fixes

* finish merges that an interrupted sync left behind ([#405](https://github.com/AksharP5/skillsync/issues/405)) ([379348f](https://github.com/AksharP5/skillsync/commit/379348fd63577e78c781999cd279be8c8ea58905))
* keep syncing when another device deletes a skill you added files to ([#404](https://github.com/AksharP5/skillsync/issues/404)) ([ede4ae4](https://github.com/AksharP5/skillsync/commit/ede4ae426a70eb06dbf2ae69192d19f628ee37e8))
* merge skill assignments that two devices change at once ([#403](https://github.com/AksharP5/skillsync/issues/403)) ([7e54530](https://github.com/AksharP5/skillsync/commit/7e545303602c0493d3f7361e6fb28d72e49e418a))
* sync files a skill's author committed despite .gitignore ([#401](https://github.com/AksharP5/skillsync/issues/401)) ([c82dd42](https://github.com/AksharP5/skillsync/commit/c82dd4277769854a1a8672257c568dcb29fb8981))

## [0.17.2](https://github.com/AksharP5/skillsync/compare/v0.17.1...v0.17.2) (2026-12-25)


### Bug Fixes

* never show agents conflict markers while a conflict waits ([#399](https://github.com/AksharP5/skillsync/issues/399)) ([6ea6ca9](https://github.com/AksharP5/skillsync/commit/6ea6ca9ce686905561b8a13b0e976365fe51cca9))

## [0.17.1](https://github.com/AksharP5/skillsync/compare/v0.17.0...v0.17.1) (2026-12-25)


### Bug Fixes

* run skillsync sync in under a second when Codex is slow ([#397](https://github.com/AksharP5/skillsync/issues/397)) ([3102b49](https://github.com/AksharP5/skillsync/commit/3102b496096651493078394c8de0b9a3ce011ba8))

## [0.17.0](https://github.com/AksharP5/skillsync/compare/v0.16.2...v0.17.0) (2026-12-25)


### Features

* print the installed release with skillsync --version ([#392](https://github.com/AksharP5/skillsync/issues/392)) ([9189212](https://github.com/AksharP5/skillsync/commit/91892122f18ae923b4fcba62c8fd6661dda412b0))
* show when syncs are failing ([#370](https://github.com/AksharP5/skillsync/issues/370)) ([de48802](https://github.com/AksharP5/skillsync/commit/de4880216d9c209f5edf4ae592b7f3e748e8551e))


### Bug Fixes

* accept a branch name with # from a custom Git host ([#384](https://github.com/AksharP5/skillsync/issues/384)) ([0bc2989](https://github.com/AksharP5/skillsync/commit/0bc298990ffd9c676df37cf75dee4f0f26ce5e4b))
* accept a vault checkout whose URL Git rewrites ([#387](https://github.com/AksharP5/skillsync/issues/387)) ([92ce693](https://github.com/AksharP5/skillsync/commit/92ce69356e09fcaa379d5897ec2595890211a179))
* adopt a skill created while sync is running ([#379](https://github.com/AksharP5/skillsync/issues/379)) ([d4545e2](https://github.com/AksharP5/skillsync/commit/d4545e287715c84e68d6158053a279dbf2e41b6b))
* change targets in the vault the menu shows ([#388](https://github.com/AksharP5/skillsync/issues/388)) ([99d6848](https://github.com/AksharP5/skillsync/commit/99d6848469b3784c33383b571808947c50260ac3))
* check every pack page before changing the catalog ([#381](https://github.com/AksharP5/skillsync/issues/381)) ([0e01f88](https://github.com/AksharP5/skillsync/commit/0e01f88a83fde5bcc497d28757d7680b6ac7b026))
* find Codex skills when CODEX_HOME is set ([#385](https://github.com/AksharP5/skillsync/issues/385)) ([a8e0428](https://github.com/AksharP5/skillsync/commit/a8e0428e2d8ae491377480bbf90f33a46772142f))
* keep a link you put inside a copied skill ([#377](https://github.com/AksharP5/skillsync/issues/377)) ([e9df3a7](https://github.com/AksharP5/skillsync/commit/e9df3a7347e8e0a3c564bdb2814e43a995334a3d))
* keep other commands working when an unrelated folder is occupied ([#396](https://github.com/AksharP5/skillsync/issues/396)) ([16b6754](https://github.com/AksharP5/skillsync/commit/16b67547983d49c232b93658259016ca914cad89))
* keep syncing when a Git hook leaves a process running ([#394](https://github.com/AksharP5/skillsync/issues/394)) ([998cbee](https://github.com/AksharP5/skillsync/commit/998cbeec792d0ce778af3d82a15200e54dcccc78))
* keep the menu open after a wrong folder, Esc or an empty vault ([#382](https://github.com/AksharP5/skillsync/issues/382)) ([e9f6995](https://github.com/AksharP5/skillsync/commit/e9f6995d1ec88d20a8e1c4a008a90d8bd3468412))
* log lasting warnings once instead of every two minutes ([#390](https://github.com/AksharP5/skillsync/issues/390)) ([ae9ddaf](https://github.com/AksharP5/skillsync/commit/ae9ddafaecd3035335ced8a8f4f2f01b94ed481a))
* put local edits back when they conflict with a pull ([#373](https://github.com/AksharP5/skillsync/issues/373)) ([bf42e0b](https://github.com/AksharP5/skillsync/commit/bf42e0bb0a2a0a1d1b0e4b96c2ec7c2de1afa9e3))
* refuse to publish a skill whose SKILL.md Git ignores ([#376](https://github.com/AksharP5/skillsync/issues/376)) ([92f20cf](https://github.com/AksharP5/skillsync/commit/92f20cf7e000b618b4854089a9cdd1f590fdfb90))
* remove what a killed sync left in a skill folder ([#378](https://github.com/AksharP5/skillsync/issues/378)) ([9588783](https://github.com/AksharP5/skillsync/commit/9588783304746591cb9c957fd6526d93dd230b4c))
* restart the background service when a sync never ends ([#395](https://github.com/AksharP5/skillsync/issues/395)) ([aaaad1d](https://github.com/AksharP5/skillsync/commit/aaaad1d2e21d21c19a217cf89b32d711ed58f4b8))
* say remove once in the sync dry run ([#393](https://github.com/AksharP5/skillsync/issues/393)) ([d1f1720](https://github.com/AksharP5/skillsync/commit/d1f17207020dec6001fb31769b7b0426fff79dd6))
* say so when an installed skill was deleted on another device ([#380](https://github.com/AksharP5/skillsync/issues/380)) ([8948392](https://github.com/AksharP5/skillsync/commit/894839277b0167458c2d3218aa2fd42975255e5d))
* **service:** keep a log of the background service on macOS ([#391](https://github.com/AksharP5/skillsync/issues/391)) ([b1ca6c6](https://github.com/AksharP5/skillsync/commit/b1ca6c6bcf9034feb5b5dba6bb53b88ccb7d4224))
* show an instruction switch as pending while one path is blocked ([#375](https://github.com/AksharP5/skillsync/issues/375)) ([d104366](https://github.com/AksharP5/skillsync/commit/d104366f52ecdf8dcc3eda0751a8f87e16421a75))
* stop a dead network connection from blocking sync ([#369](https://github.com/AksharP5/skillsync/issues/369)) ([7714237](https://github.com/AksharP5/skillsync/commit/7714237cc9e3109c9f436bfe35f1c12a8131a22e))
* tell devices with similar names apart in the matrix ([#386](https://github.com/AksharP5/skillsync/issues/386)) ([99f6664](https://github.com/AksharP5/skillsync/commit/99f6664599cf3de10bc4a3a852670cf860e61db7))
* wait for a running sync instead of failing the command ([#389](https://github.com/AksharP5/skillsync/issues/389)) ([1949988](https://github.com/AksharP5/skillsync/commit/1949988f630cd292727b730200312e003375483a))


### Performance Improvements

* stop large files from using gigabytes of memory in the pre-push check ([#374](https://github.com/AksharP5/skillsync/issues/374)) ([807366a](https://github.com/AksharP5/skillsync/commit/807366a2071f1c5431694e7cb8e0a46a2392a716))
* stop listing agent plugins on every sync ([#372](https://github.com/AksharP5/skillsync/issues/372)) ([c9783f8](https://github.com/AksharP5/skillsync/commit/c9783f82b369fb150e0a6b2e0a4df0bb4a77b8fe))
* stop syncing twice when you edit a device from the matrix ([#383](https://github.com/AksharP5/skillsync/issues/383)) ([1f0dfef](https://github.com/AksharP5/skillsync/commit/1f0dfefa3617b16431d148da9c15be9c9cc0a194))

## [0.16.2](https://github.com/AksharP5/skillsync/compare/v0.16.1...v0.16.2) (2026-12-25)


### Bug Fixes

* sync everything else when one folder is blocked ([#367](https://github.com/AksharP5/skillsync/issues/367)) ([03e91b6](https://github.com/AksharP5/skillsync/commit/03e91b687dbef0f86dfc5fe7d2c6c95abc3b3257))

## [0.16.1](https://github.com/AksharP5/skillsync/compare/v0.16.0...v0.16.1) (2026-12-25)


### Bug Fixes

* recover when a failed sync and another device both add skills ([#360](https://github.com/AksharP5/skillsync/issues/360)) ([57c4512](https://github.com/AksharP5/skillsync/commit/57c4512a7fc545a9e37e68d762b6a345989e3d5f))
* remove a committed node_modules link that replaces installed dependencies ([#363](https://github.com/AksharP5/skillsync/issues/363)) ([c98da31](https://github.com/AksharP5/skillsync/commit/c98da317364604ee2990a55492478758f406d9c3))
* stop a hanging agent CLI from stalling every sync for 30 seconds ([#359](https://github.com/AksharP5/skillsync/issues/359)) ([ffaecaf](https://github.com/AksharP5/skillsync/commit/ffaecaf0e6bd264ad2cbde49908e7c988f0bc883))


### Performance Improvements

* halve the Git processes an idle sync starts ([#364](https://github.com/AksharP5/skillsync/issues/364)) ([d9ebdcd](https://github.com/AksharP5/skillsync/commit/d9ebdcd25335d18f896afdae60cee555eedf1ddc))
* make idle syncs 6x faster by not rereading unchanged files ([#361](https://github.com/AksharP5/skillsync/issues/361)) ([44ae4e4](https://github.com/AksharP5/skillsync/commit/44ae4e4194fa232bd2c6bcc6d2caa183c55df049))

## [0.16.0](https://github.com/AksharP5/skillsync/compare/v0.15.5...v0.16.0) (2026-12-11)


### Features

* share newly adopted skills across selected agents on one device ([#357](https://github.com/AksharP5/skillsync/issues/357)) ([1010cbb](https://github.com/AksharP5/skillsync/commit/1010cbb758e38e9da0ced745727e7307732b480b)), closes [#353](https://github.com/AksharP5/skillsync/issues/353)


### Bug Fixes

* let Claude Code manage its built-in plugins ([#356](https://github.com/AksharP5/skillsync/issues/356)) ([d3bbae8](https://github.com/AksharP5/skillsync/commit/d3bbae827e3f3d5e6a69fabcc270ece626817379)), closes [#354](https://github.com/AksharP5/skillsync/issues/354)
* report broken skill links during scan and sync ([#355](https://github.com/AksharP5/skillsync/issues/355)) ([700bf71](https://github.com/AksharP5/skillsync/commit/700bf71514a9e9b649951499efe2b38317922582)), closes [#352](https://github.com/AksharP5/skillsync/issues/352)

## [0.15.5](https://github.com/AksharP5/skillsync/compare/v0.15.4...v0.15.5) (2026-12-11)


### Bug Fixes

* ignore a relative XDG_CONFIG_HOME for OpenCode instructions too ([#349](https://github.com/AksharP5/skillsync/issues/349)) ([ce48975](https://github.com/AksharP5/skillsync/commit/ce48975f6ffe7f1ccaf7f52ed0c803fb4bd4e8f6))
* keep instruction links when a path is reselected with different casing ([#340](https://github.com/AksharP5/skillsync/issues/340)) ([a370142](https://github.com/AksharP5/skillsync/commit/a3701425d4dc2b9a55dd27c5a5e5c2829028d7fa))
* keep syncing when a skill folder name has no ASCII letters ([#336](https://github.com/AksharP5/skillsync/issues/336)) ([a4a1c65](https://github.com/AksharP5/skillsync/commit/a4a1c651aff3d977001d2af28c134bbf03131504))
* keep the interactive menu open when an answer is rejected ([#346](https://github.com/AksharP5/skillsync/issues/346)) ([29f6825](https://github.com/AksharP5/skillsync/commit/29f6825c6da0ab5ff403f2feb841702f8ddb0127))
* report kept instruction backups when import or use fails partway ([#341](https://github.com/AksharP5/skillsync/issues/341)) ([f4fc12f](https://github.com/AksharP5/skillsync/commit/f4fc12fcdba67b07ca64b57a02ec238f001717fe))
* stop an unused Claude marketplace from choosing another device's plugin source ([#335](https://github.com/AksharP5/skillsync/issues/335)) ([98983f3](https://github.com/AksharP5/skillsync/commit/98983f3522ea184690edeb1050639f721c8c0500))
* stop listing plugin skills as local copies in skillsync installed ([#350](https://github.com/AksharP5/skillsync/issues/350)) ([dbf94fc](https://github.com/AksharP5/skillsync/commit/dbf94fcb27ecca91f94c120e10ad3ceeba6585e1))
* use copy mode for Antigravity skill targets ([#351](https://github.com/AksharP5/skillsync/issues/351)) ([1eff7ac](https://github.com/AksharP5/skillsync/commit/1eff7acdfe0e8a82755240f960550164b6355e74))


### Performance Improvements

* cut git spawns for adding many skills from a Git source by 28% ([#344](https://github.com/AksharP5/skillsync/issues/344)) ([b272623](https://github.com/AksharP5/skillsync/commit/b2726232258f1f48acc6a9c9d3a163471d093381))
* cut the Git processes an idle sync starts from 28 to 19 ([#338](https://github.com/AksharP5/skillsync/issues/338)) ([9d6c207](https://github.com/AksharP5/skillsync/commit/9d6c2076d3fa374297b30aad5701274bb8e8d274))
* hash each skill against only its own ignored files ([#337](https://github.com/AksharP5/skillsync/issues/337)) ([9426187](https://github.com/AksharP5/skillsync/commit/9426187083ba70a43021655cf8e06bcc3089ccc6))
* list vault skills 30% faster by skipping unused ownership checks ([#345](https://github.com/AksharP5/skillsync/issues/345)) ([edd6b9e](https://github.com/AksharP5/skillsync/commit/edd6b9e9de1d785e6ecc40aed673a5c5e986303e))
* run a third fewer git commands for instruction changes ([#342](https://github.com/AksharP5/skillsync/issues/342)) ([ac57896](https://github.com/AksharP5/skillsync/commit/ac578964e0e33dcdcf85b2ac4c9eda9dd5d70ef3))
* skip the extra vault check when an idle sync has nothing to commit ([#339](https://github.com/AksharP5/skillsync/issues/339)) ([a33b288](https://github.com/AksharP5/skillsync/commit/a33b288846cb38151308df370371e1d483ae521a))

## [0.15.4](https://github.com/AksharP5/skillsync/compare/v0.15.3...v0.15.4) (2026-12-01)


### Bug Fixes

* accept literal skill names in CLI commands ([#304](https://github.com/AksharP5/skillsync/issues/304)) ([f4779c4](https://github.com/AksharP5/skillsync/commit/f4779c4dec71d0ca02f92b599ac3154279bca189))
* avoid device report commits when only the locale changes ([#332](https://github.com/AksharP5/skillsync/issues/332)) ([e87928f](https://github.com/AksharP5/skillsync/commit/e87928fa6b100a1a1a481b9bb00314aa2eabd506))
* check merged commits before publishing vault history ([#289](https://github.com/AksharP5/skillsync/issues/289)) ([f9bf0fe](https://github.com/AksharP5/skillsync/commit/f9bf0fe72735952bc984a2838b8033c9ade6db74))
* display literal category names on generated group pages ([#313](https://github.com/AksharP5/skillsync/issues/313)) ([fbf8685](https://github.com/AksharP5/skillsync/commit/fbf868550bf295ee7e73e307c2a5c7e220e90fb6))
* honor explicit skill source classifications in generated groups ([#312](https://github.com/AksharP5/skillsync/issues/312)) ([3ca4cb0](https://github.com/AksharP5/skillsync/commit/3ca4cb0d79fc24508f8f3f94083e7612a6c4d07c))
* import the selected Git branch when its name contains a hash ([#279](https://github.com/AksharP5/skillsync/issues/279)) ([ae348d0](https://github.com/AksharP5/skillsync/commit/ae348d0496755a8ec97780599687209588f0881c))
* install skills and back up instructions with long filenames ([#311](https://github.com/AksharP5/skillsync/issues/311)) ([35f1823](https://github.com/AksharP5/skillsync/commit/35f182357f64961f5a5bf50d5f7b45792eee3147))
* keep damaged snapshots out of rollback retention ([#283](https://github.com/AksharP5/skillsync/issues/283)) ([5fac994](https://github.com/AksharP5/skillsync/commit/5fac9940da8285ef8fa2565fb080abd6e7103af3))
* keep interrupted matrix edits from publishing partial assignments ([#319](https://github.com/AksharP5/skillsync/issues/319)) ([b163688](https://github.com/AksharP5/skillsync/commit/b163688c9d14b942bf4ff6cc2c664ce6cb6ce499))
* keep plugin status and reports consistent across locales ([#330](https://github.com/AksharP5/skillsync/issues/330)) ([24d3eda](https://github.com/AksharP5/skillsync/commit/24d3eda2b188638f7666439bb85d0fc52a61c767))
* keep skill folders discoverable beside invalid SKILL.md markers ([#294](https://github.com/AksharP5/skillsync/issues/294)) ([570463b](https://github.com/AksharP5/skillsync/commit/570463b935a1b49231ec36e835ceb1d3279b55e6))
* keep stale plugin reports out of current status ([#288](https://github.com/AksharP5/skillsync/issues/288)) ([3c76485](https://github.com/AksharP5/skillsync/commit/3c764855f86477e8be203bce7f296727bb13ee5b))
* keep unchanged skill catalogs from creating new Git commits ([#324](https://github.com/AksharP5/skillsync/issues/324)) ([a534d51](https://github.com/AksharP5/skillsync/commit/a534d518034e46071d911649ce1ddaef8ffa4776))
* keep vault operations inside the configured Git checkout ([#314](https://github.com/AksharP5/skillsync/issues/314)) ([873cf34](https://github.com/AksharP5/skillsync/commit/873cf347624715591626552e55a29c53b98a34af))
* keep wide skill and device names aligned in the matrix ([#293](https://github.com/AksharP5/skillsync/issues/293)) ([6ab0bfe](https://github.com/AksharP5/skillsync/commit/6ab0bfea04916b6f4986fbb608f7ed2cfbac7f2a))
* leave plugins from unrelated Claude marketplaces alone ([#321](https://github.com/AksharP5/skillsync/issues/321)) ([e4c7dbc](https://github.com/AksharP5/skillsync/commit/e4c7dbc464848aeab3c9e06f34056a72894c2900))
* list installed skills for equivalent Unicode target names ([#302](https://github.com/AksharP5/skillsync/issues/302)) ([f7d823a](https://github.com/AksharP5/skillsync/commit/f7d823a1f79192340a112550b60fc8ce7a877502))
* open and install packs with literal names from group pages ([#287](https://github.com/AksharP5/skillsync/issues/287)) ([ef899df](https://github.com/AksharP5/skillsync/commit/ef899df30a9d4342cb9e86426441a7ac93f115c9))
* preserve config permissions when saving ([#310](https://github.com/AksharP5/skillsync/issues/310)) ([ec790a1](https://github.com/AksharP5/skillsync/commit/ec790a1837c54fa43e7a37995e533b05e79decb8))
* preserve distinct Unicode skills during deletion ([#284](https://github.com/AksharP5/skillsync/issues/284)) ([8d39a62](https://github.com/AksharP5/skillsync/commit/8d39a62875b914191b3d064a828b90f303b74187))
* preserve edited pack pages when removing obsolete groups ([#317](https://github.com/AksharP5/skillsync/issues/317)) ([1e63dfa](https://github.com/AksharP5/skillsync/commit/1e63dfaf294a7d1e167dd4cfc0a3d7eedec769ba))
* preserve generated packs when a config link breaks ([#280](https://github.com/AksharP5/skillsync/issues/280)) ([97fbd98](https://github.com/AksharP5/skillsync/commit/97fbd989d4b1c2599521d561dc2b505119de9fd9))
* preserve instruction files using the reserved shared profile name ([#301](https://github.com/AksharP5/skillsync/issues/301)) ([54b21e2](https://github.com/AksharP5/skillsync/commit/54b21e2abed345eb3038cc65c1c997dfa53cdf8b))
* preserve legacy device paths during remote assignment edits ([#309](https://github.com/AksharP5/skillsync/issues/309)) ([e1e0369](https://github.com/AksharP5/skillsync/commit/e1e0369b169799a9234080f8a80b8f8c37740d90))
* preserve literal paths in LaunchAgent property lists ([#285](https://github.com/AksharP5/skillsync/issues/285)) ([d02895e](https://github.com/AksharP5/skillsync/commit/d02895ebe5a6fa0bf8256ef423ea2aff3402c800))
* preserve vault data across failed and concurrent syncs ([#276](https://github.com/AksharP5/skillsync/issues/276)) ([45c4166](https://github.com/AksharP5/skillsync/commit/45c416641ca2b085c985807b46c6d9ef846251e1))
* preserve vault state across concurrent imports and failed recovery ([#278](https://github.com/AksharP5/skillsync/issues/278)) ([2a18ed5](https://github.com/AksharP5/skillsync/commit/2a18ed59375ef9186fd97387d431f21173d2411b))
* prevent pack name collisions from installing the wrong skills ([#331](https://github.com/AksharP5/skillsync/issues/331)) ([4da39cc](https://github.com/AksharP5/skillsync/commit/4da39cc9ac6e52c966878072e12a327e69e515b2))
* reject assignment changes when device generations cannot advance ([#328](https://github.com/AksharP5/skillsync/issues/328)) ([2c6a53f](https://github.com/AksharP5/skillsync/commit/2c6a53f7530cfe96ca69aa4868001cc7184eae9b))
* restore device metadata bytes and permissions after a failed update ([#303](https://github.com/AksharP5/skillsync/issues/303)) ([61a1a38](https://github.com/AksharP5/skillsync/commit/61a1a3898cbf8cc2e792d2a166f92a38f720506c))
* return the saved instruction path after reordering or clearing links ([#306](https://github.com/AksharP5/skillsync/issues/306)) ([037c46d](https://github.com/AksharP5/skillsync/commit/037c46d11684658341746fcb5f100f22181ac80b))
* show what sync will do to restored skill copies and links ([#292](https://github.com/AksharP5/skillsync/issues/292)) ([8051009](https://github.com/AksharP5/skillsync/commit/8051009063a8e1b7cc74ab049b02829d8b495ab3))
* treat paths and names entered in menus literally ([#282](https://github.com/AksharP5/skillsync/issues/282)) ([b878d14](https://github.com/AksharP5/skillsync/commit/b878d14f1b50a6975973356eb1a18bb8c5a62d82))
* unlink instruction files through equivalent directory paths ([#326](https://github.com/AksharP5/skillsync/issues/326)) ([5fda3f3](https://github.com/AksharP5/skillsync/commit/5fda3f36b65a2a8ad8223b05d7a239fdd248e544))
* validate group fields before replacing packs ([#286](https://github.com/AksharP5/skillsync/issues/286)) ([6b7a341](https://github.com/AksharP5/skillsync/commit/6b7a3419748c053d6f3b83c375ededc0ff9b19ab))
* validate plugin selections before initializing the vault ([#281](https://github.com/AksharP5/skillsync/issues/281)) ([27fdfaf](https://github.com/AksharP5/skillsync/commit/27fdfaf093ca279debfa86863c0d993c0f2dd5a9))


### Performance Improvements

* avoid repeated folder lookups during vault checks ([#320](https://github.com/AksharP5/skillsync/issues/320)) ([46aa0ef](https://github.com/AksharP5/skillsync/commit/46aa0ef9cdd33ad4bcc60c4fce55eb452f48af34))
* avoid sorting device assignments again when reading them ([#318](https://github.com/AksharP5/skillsync/issues/318)) ([c5b7560](https://github.com/AksharP5/skillsync/commit/c5b7560d91b5c668b605743da77ded9117285d1c))
* share skill membership across group filters ([#305](https://github.com/AksharP5/skillsync/issues/305)) ([f81a4d2](https://github.com/AksharP5/skillsync/commit/f81a4d201c4dd5e03a8579191f202633d73ad0f0))
* skip reading retained instruction profiles during cleanup ([#322](https://github.com/AksharP5/skillsync/issues/322)) ([e31ed5b](https://github.com/AksharP5/skillsync/commit/e31ed5b662b10e2ef87a56db0c90bc6a6bdeed50))

## [0.15.3](https://github.com/AksharP5/skillsync/compare/v0.15.2...v0.15.3) (2026-11-27)


### Bug Fixes

* accept --target and -t together ([#259](https://github.com/AksharP5/skillsync/issues/259)) ([8e6e762](https://github.com/AksharP5/skillsync/commit/8e6e762ddee66b4243b6ec76c9d5ad5093b1e2b9))
* ask to rerun setup when a device's private target paths are missing ([#264](https://github.com/AksharP5/skillsync/issues/264)) ([7c73768](https://github.com/AksharP5/skillsync/commit/7c737683d5a3e9049d5edb34526e273762447935))
* check for git and an authenticated gh before connect ([#263](https://github.com/AksharP5/skillsync/issues/263)) ([9691788](https://github.com/AksharP5/skillsync/commit/9691788098ea442584744ec24d333c3db182f5e0))
* detect skills whose frontmatter name has no ASCII letters ([#257](https://github.com/AksharP5/skillsync/issues/257)) ([d7ea8b1](https://github.com/AksharP5/skillsync/commit/d7ea8b1b5a42808eba683f10579e9dce6793e90d))
* exit 1 from doctor when a check fails ([#262](https://github.com/AksharP5/skillsync/issues/262)) ([30d59db](https://github.com/AksharP5/skillsync/commit/30d59dbf70207c363bed0861d20d14d403d9cc8f))
* keep a copy of files that rollback replaces ([#271](https://github.com/AksharP5/skillsync/issues/271)) ([324dd7b](https://github.com/AksharP5/skillsync/commit/324dd7b2763794d3eea5e076fce40e230c4538a4))
* keep CLAUDE.md on the selected profile when other paths are given ([#275](https://github.com/AksharP5/skillsync/issues/275)) ([867dd1e](https://github.com/AksharP5/skillsync/commit/867dd1e770a1a88b42fcddd3cf16525690e8d079))
* merge registry rebase conflicts and abort other rebase conflicts cleanly ([#267](https://github.com/AksharP5/skillsync/issues/267)) ([48e0de1](https://github.com/AksharP5/skillsync/commit/48e0de1bc65ee343515ba59a04c53532226fef99))
* recover locks whose PID was reused after a reboot or restart ([#268](https://github.com/AksharP5/skillsync/issues/268)) ([c90e070](https://github.com/AksharP5/skillsync/commit/c90e070c8063c98101eac31539fbc718379203f1))
* reject conflicting targets at 'target add' instead of breaking every sync ([#273](https://github.com/AksharP5/skillsync/issues/273)) ([921d2fc](https://github.com/AksharP5/skillsync/commit/921d2fc39bd3d1c0c0df6eb6648337a2971b0334))
* reject removing a target that is not configured ([#260](https://github.com/AksharP5/skillsync/issues/260)) ([926d90a](https://github.com/AksharP5/skillsync/commit/926d90afa3754b94cc07b24b19c795079af758b1))
* relink a CLAUDE.md that points at a managed AGENTS.md ([#270](https://github.com/AksharP5/skillsync/issues/270)) ([2ac12c7](https://github.com/AksharP5/skillsync/commit/2ac12c7d17727072d800ce1d3cb45752fd623763))
* remove dangling projections behind a symlinked target folder ([#266](https://github.com/AksharP5/skillsync/issues/266)) ([6d6280d](https://github.com/AksharP5/skillsync/commit/6d6280d00358970626e7f995107e2dc8eb01ce5a))
* report symlinked folders in managed copies as local changes ([#258](https://github.com/AksharP5/skillsync/issues/258)) ([50e47d7](https://github.com/AksharP5/skillsync/commit/50e47d7625a73909b4574eed4f9255b6c44207d0))
* restore a cleaned-up skill that another device assigned before the cleanup was pushed ([#272](https://github.com/AksharP5/skillsync/issues/272)) ([6374ecc](https://github.com/AksharP5/skillsync/commit/6374ecc235c06789a910fc9939c4faf869ae79b7))
* run the default subcommand when only options are given ([#261](https://github.com/AksharP5/skillsync/issues/261)) ([416d56b](https://github.com/AksharP5/skillsync/commit/416d56b3fd91bd3caebd3f2107212817bd0831c1))
* skip new local skills that fail the content check instead of aborting sync ([#265](https://github.com/AksharP5/skillsync/issues/265)) ([5a0fa66](https://github.com/AksharP5/skillsync/commit/5a0fa665ec1d43d5833131c027cf6b3ff872498e))
* write through a symlinked config file ([#274](https://github.com/AksharP5/skillsync/issues/274)) ([cef559c](https://github.com/AksharP5/skillsync/commit/cef559cc56d67a34741cc1150e43c2f29a07ad1f))

## [0.15.2](https://github.com/AksharP5/skillsync/compare/v0.15.1...v0.15.2) (2026-11-23)


### Bug Fixes

* honor repeated CLI list options ([#255](https://github.com/AksharP5/skillsync/issues/255)) ([0d90885](https://github.com/AksharP5/skillsync/commit/0d90885a24c7482119b14b09346b2c49c1294ed9))

## [0.15.1](https://github.com/AksharP5/skillsync/compare/v0.15.0...v0.15.1) (2026-11-10)


### Bug Fixes

* refuse to delete a skill that isn't in the vault ([#251](https://github.com/AksharP5/skillsync/issues/251)) ([a7220fe](https://github.com/AksharP5/skillsync/commit/a7220fe70d0eae874d56b7de60ff1153aa9e36d2))

## [0.15.0](https://github.com/AksharP5/skillsync/compare/v0.14.0...v0.15.0) (2026-11-10)


### Features

* keep Claude Code plugins in sync across devices ([#249](https://github.com/AksharP5/skillsync/issues/249)) ([5d3e1a1](https://github.com/AksharP5/skillsync/commit/5d3e1a1110f1c2e69f8238b86fecea64aeeaf5c4))


### Bug Fixes

* align Node requirements with prompt dependency support ([#216](https://github.com/AksharP5/skillsync/issues/216)) ([d57d6ad](https://github.com/AksharP5/skillsync/commit/d57d6ad1562eeafea78dce53353edf8e2a569c2c))
* apply pulled changes before retrying a sync push ([#107](https://github.com/AksharP5/skillsync/issues/107)) ([869c004](https://github.com/AksharP5/skillsync/commit/869c0049e1e49585292605237bc7634e5de7e87c))
* clear remote assignments when deleting from a stale vault ([#153](https://github.com/AksharP5/skillsync/issues/153)) ([307ddeb](https://github.com/AksharP5/skillsync/commit/307ddeb66ae3d9567ce82594ed1e795900e648f9))
* **cli:** report pending plugin profile assignments accurately ([#105](https://github.com/AksharP5/skillsync/issues/105)) ([e3e3859](https://github.com/AksharP5/skillsync/commit/e3e3859bef8a1fde32053b9cec365fe4756988aa))
* **cli:** suggest unlinked instruction paths in settings ([#121](https://github.com/AksharP5/skillsync/issues/121)) ([bcbe710](https://github.com/AksharP5/skillsync/commit/bcbe71029a3e31df69c6ee638b9aa27a7f47b2bb))
* confirm eligible local folders before vault updates ([#200](https://github.com/AksharP5/skillsync/issues/200)) ([ab4c33b](https://github.com/AksharP5/skillsync/commit/ab4c33b679b80d332e79c9738b0b7c2f6b4d974e))
* consolidate imported and auto-adopted skills through directory aliases ([#197](https://github.com/AksharP5/skillsync/issues/197)) ([5ddc8a5](https://github.com/AksharP5/skillsync/commit/5ddc8a5f82bb8cd2ef4b41d54e92f773f90d462d))
* detect owned skill projections by their vault name ([#116](https://github.com/AksharP5/skillsync/issues/116)) ([21c4a85](https://github.com/AksharP5/skillsync/commit/21c4a854dac087ee185c6f8d5385920b7067103e))
* detect tools using the running process PATH ([#177](https://github.com/AksharP5/skillsync/issues/177)) ([4abd99a](https://github.com/AksharP5/skillsync/commit/4abd99a228d6423a6221387541739aca68d94ca1))
* discover OpenCode skills in the XDG config directory ([#109](https://github.com/AksharP5/skillsync/issues/109)) ([54a83f7](https://github.com/AksharP5/skillsync/commit/54a83f7ea1db462956f04e40a939fc0e601fa434))
* distinguish directory file boundaries in hashes ([#226](https://github.com/AksharP5/skillsync/issues/226)) ([2045568](https://github.com/AksharP5/skillsync/commit/2045568ead89291c11fb478f10253580f5e059f4))
* fail safely on scan errors and invalid vault metadata ([#94](https://github.com/AksharP5/skillsync/issues/94)) ([62080a7](https://github.com/AksharP5/skillsync/commit/62080a785e3a7ccb4d5c8c15faf8747c4c9b3a30))
* follow configuration changes in background sync ([#171](https://github.com/AksharP5/skillsync/issues/171)) ([28b427e](https://github.com/AksharP5/skillsync/commit/28b427e9c6ec0660d5567da122bf0689ecda66c9))
* honor local sources and renamed skill assignments ([#91](https://github.com/AksharP5/skillsync/issues/91)) ([da749ad](https://github.com/AksharP5/skillsync/commit/da749ad180313c7f43d84d2582b1c81947264f00))
* import new agent skills alongside managed copies ([#159](https://github.com/AksharP5/skillsync/issues/159)) ([afedd66](https://github.com/AksharP5/skillsync/commit/afedd666c4b6879bcfdd5eae26179632fec2e83a))
* install Linux services in the XDG config directory ([#101](https://github.com/AksharP5/skillsync/issues/101)) ([4762cbe](https://github.com/AksharP5/skillsync/commit/4762cbe1e42e66b08c043f7d54cc0a4223a227b4))
* keep backup creation order when the clock moves backward ([#247](https://github.com/AksharP5/skillsync/issues/247)) ([a2b0e19](https://github.com/AksharP5/skillsync/commit/a2b0e19d29226bd68a7af8f46b0373529ab3e82a))
* keep configured paths stable across working directories ([#99](https://github.com/AksharP5/skillsync/issues/99)) ([262b140](https://github.com/AksharP5/skillsync/commit/262b140f1e66f1db42a00bc28b73a6cc1d58ed9c))
* keep Cursor rules stable through directory aliases ([#123](https://github.com/AksharP5/skillsync/issues/123)) ([e45c411](https://github.com/AksharP5/skillsync/commit/e45c4119e23834711a761fbd857def2256649c4e))
* keep declined skill selections from installing later ([#145](https://github.com/AksharP5/skillsync/issues/145)) ([e6f169f](https://github.com/AksharP5/skillsync/commit/e6f169f5ddaef4ed2f175d326fa5d23291f8a5e5))
* keep device identity when rerunning setup or connect ([#169](https://github.com/AksharP5/skillsync/issues/169)) ([d3b88cf](https://github.com/AksharP5/skillsync/commit/d3b88cf3bd86a8902db8a3db418d604947f191c9))
* keep failed instruction forks retryable ([#206](https://github.com/AksharP5/skillsync/issues/206)) ([b5b14f9](https://github.com/AksharP5/skillsync/commit/b5b14f97bb4fa23dadfc592373378c1054d95776))
* keep failed instruction profile creation retryable ([#143](https://github.com/AksharP5/skillsync/issues/143)) ([64033c6](https://github.com/AksharP5/skillsync/commit/64033c6781b0894961025fb1fea940c0afee995a))
* keep failed local skill adoption retryable ([#208](https://github.com/AksharP5/skillsync/issues/208)) ([91a825b](https://github.com/AksharP5/skillsync/commit/91a825be51810d79c12fb9dd410e652d15b0cb31))
* keep instruction destinations stable across directories ([#103](https://github.com/AksharP5/skillsync/issues/103)) ([8df5501](https://github.com/AksharP5/skillsync/commit/8df5501eacd8e4d6830a8b0513163984335f6573))
* keep pack listing from rewriting vault files ([#179](https://github.com/AksharP5/skillsync/issues/179)) ([3c43b28](https://github.com/AksharP5/skillsync/commit/3c43b28ac64f26c0a7f5edc0850644b1c575ac38))
* keep read-only skill copies recoverable during sync ([#128](https://github.com/AksharP5/skillsync/issues/128)) ([e101880](https://github.com/AksharP5/skillsync/commit/e101880be697ff51f96f55877f20093dc8705d9c))
* keep remote skill names stable and honor name overrides ([#97](https://github.com/AksharP5/skillsync/issues/97)) ([cf90147](https://github.com/AksharP5/skillsync/commit/cf9014731ae10cddbbc715fdd8f4ad107405a7b5))
* keep sync working after remote skill deletion ([#125](https://github.com/AksharP5/skillsync/issues/125)) ([96c7a72](https://github.com/AksharP5/skillsync/commit/96c7a72524098ede0982473a6c757e84adfa1845))
* keep target folders consistent with managed projections ([#87](https://github.com/AksharP5/skillsync/issues/87)) ([c62a88a](https://github.com/AksharP5/skillsync/commit/c62a88a64ae8a9c4acc1f0dd00976ecaeb2ec19b))
* keep Unicode Git paths from corrupting skill hashes ([#195](https://github.com/AksharP5/skillsync/issues/195)) ([4cdbe30](https://github.com/AksharP5/skillsync/commit/4cdbe30b03209a0a7537c9ad325d4ecf3c1bf67b))
* keep vault skills recoverable during deletion ([#155](https://github.com/AksharP5/skillsync/issues/155)) ([c77589e](https://github.com/AksharP5/skillsync/commit/c77589e552f5de06aaf13d82ae6131f4a44ab6cf))
* preflight target moves before removing working projections ([#198](https://github.com/AksharP5/skillsync/issues/198)) ([e8a503a](https://github.com/AksharP5/skillsync/commit/e8a503a6c3af93a8df4451d1d1c6a47894de0027))
* preserve active instructions through setup failures ([#203](https://github.com/AksharP5/skillsync/issues/203)) ([c8eed9a](https://github.com/AksharP5/skillsync/commit/c8eed9ad4eaa4a851c21eceba1163f62bc641b96))
* preserve complete Cursor rules when refresh fails ([#183](https://github.com/AksharP5/skillsync/issues/183)) ([e246b43](https://github.com/AksharP5/skillsync/commit/e246b43fb16663ed33ce00fbf2fc80ce2fb13895))
* preserve concurrent assignments when applying matrix edits ([#151](https://github.com/AksharP5/skillsync/issues/151)) ([f012bb6](https://github.com/AksharP5/skillsync/commit/f012bb655de9404a1e8808d244f2521c692150d5))
* preserve concurrently initialized private device state ([#242](https://github.com/AksharP5/skillsync/issues/242)) ([12a3ea6](https://github.com/AksharP5/skillsync/commit/12a3ea6a2494e18c43fdf6e9cae9604a5b141731))
* preserve every local skill path in adoption baselines ([#115](https://github.com/AksharP5/skillsync/issues/115)) ([68bd001](https://github.com/AksharP5/skillsync/commit/68bd001ff34f4d6be8c03e0e67d6c36fa4774d4b))
* preserve exclusive apply locks during recovery ([#196](https://github.com/AksharP5/skillsync/issues/196)) ([7939606](https://github.com/AksharP5/skillsync/commit/7939606039665f0361ef1d30a2b01d696b911cba))
* preserve instructions after interrupted profile switches ([#85](https://github.com/AksharP5/skillsync/issues/85)) ([633a458](https://github.com/AksharP5/skillsync/commit/633a45832db984888ba3281c32aed6fcf2e1bd8a))
* preserve instructions when detaching a managed link fails ([#135](https://github.com/AksharP5/skillsync/issues/135)) ([db971f2](https://github.com/AksharP5/skillsync/commit/db971f2544247b8a4ce8b111df64c1af40560685))
* preserve legacy assignments when deleting a skill ([#117](https://github.com/AksharP5/skillsync/issues/117)) ([5555169](https://github.com/AksharP5/skillsync/commit/5555169b01f543878c3e7a4ca2b96c489dbbde6d))
* preserve literal installation paths in systemd services ([#215](https://github.com/AksharP5/skillsync/issues/215)) ([72e6ca2](https://github.com/AksharP5/skillsync/commit/72e6ca2129dec71c863560555e41c5d7a587e57c))
* preserve percent signs in Linux service paths ([#133](https://github.com/AksharP5/skillsync/issues/133)) ([f17cc4e](https://github.com/AksharP5/skillsync/commit/f17cc4eb98c5a1723b6e16e6a1a0d1dc89f80aff))
* preserve plugin reports when inventory is malformed ([#90](https://github.com/AksharP5/skillsync/issues/90)) ([792c5d6](https://github.com/AksharP5/skillsync/commit/792c5d62d1b79d938cb82bda9f84b7cac92a81f5))
* preserve relative links in projection backups ([#149](https://github.com/AksharP5/skillsync/issues/149)) ([3d16e1d](https://github.com/AksharP5/skillsync/commit/3d16e1d8b5737c0a9b3edc0bfa476d55b38f1e7e))
* preserve replacement files during read-only cleanup ([#209](https://github.com/AksharP5/skillsync/issues/209)) ([afad5ec](https://github.com/AksharP5/skillsync/commit/afad5ec45d74012700e1958a161a878da1ef686d))
* preserve standalone skills when removal lacks permission ([#199](https://github.com/AksharP5/skillsync/issues/199)) ([856848c](https://github.com/AksharP5/skillsync/commit/856848c65f7468f449c83053915ef267013375e5))
* preserve vault history for identical targeted adds ([#194](https://github.com/AksharP5/skillsync/issues/194)) ([b46cfed](https://github.com/AksharP5/skillsync/commit/b46cfed7ac0c9bb3da60f0c279252185fadf076a))
* preserve vault skills during failed overwrites ([#114](https://github.com/AksharP5/skillsync/issues/114)) ([49d0949](https://github.com/AksharP5/skillsync/commit/49d0949149f6a835302fa365aafb80db83683d27))
* prevent descendant pipes from stalling subprocess timeouts ([#219](https://github.com/AksharP5/skillsync/issues/219)) ([1b3dbcd](https://github.com/AksharP5/skillsync/commit/1b3dbcdc7634606d304630260952bb6e9a130bf4))
* prevent sync rollback from undoing newer applies ([#238](https://github.com/AksharP5/skillsync/issues/238)) ([91a95a8](https://github.com/AksharP5/skillsync/commit/91a95a8edd7a514e70b0cc02deaefd11696f71d6))
* protect automatic cleanup from concurrent state writers ([#241](https://github.com/AksharP5/skillsync/issues/241)) ([fd05a2b](https://github.com/AksharP5/skillsync/commit/fd05a2b75b9ac7f02de72d83078b8693fcc3e2a9))
* recover stale vaults when rerunning setup ([#147](https://github.com/AksharP5/skillsync/issues/147)) ([56725e4](https://github.com/AksharP5/skillsync/commit/56725e48717e1288edbb336781e9fa889552ea27))
* reject empty uninstall destinations before removal ([#175](https://github.com/AksharP5/skillsync/issues/175)) ([8027a5c](https://github.com/AksharP5/skillsync/commit/8027a5c7e84ddd91fba89e0523d5b3458e3a7933))
* reject invalid command arguments before touching the vault ([#248](https://github.com/AksharP5/skillsync/issues/248)) ([317e950](https://github.com/AksharP5/skillsync/commit/317e9504b2eb22c9b30f0f649e8e6b110262355c))
* reject invalid detected names before saving inventory ([#230](https://github.com/AksharP5/skillsync/issues/230)) ([ee50b3c](https://github.com/AksharP5/skillsync/commit/ee50b3c90473f57063825602332bada9fbd342d3))
* reject invalid device state before removing skills ([#96](https://github.com/AksharP5/skillsync/issues/96)) ([35b8ee7](https://github.com/AksharP5/skillsync/commit/35b8ee7bbc66f3a92f7175ea0e4d4849df26e655))
* reject invalid group config before replacing packs ([#181](https://github.com/AksharP5/skillsync/issues/181)) ([d5d85a4](https://github.com/AksharP5/skillsync/commit/d5d85a424ef91dc428a673d4bf9721dcef1a3f87))
* reject malformed config before selecting a vault ([#89](https://github.com/AksharP5/skillsync/issues/89)) ([e309a05](https://github.com/AksharP5/skillsync/commit/e309a0597bc47316389d33f2c6da851bc8c217fb))
* reject overflowing daemon intervals ([#213](https://github.com/AksharP5/skillsync/issues/213)) ([3675fcf](https://github.com/AksharP5/skillsync/commit/3675fcf39d515ba7b687990d9ea0d7d645f44595))
* reject pack objects without skill lists ([#204](https://github.com/AksharP5/skillsync/issues/204)) ([773e141](https://github.com/AksharP5/skillsync/commit/773e141b3de367bf756112687a0a27682a22f29a))
* reject target names reserved for global installs ([#124](https://github.com/AksharP5/skillsync/issues/124)) ([e3d6096](https://github.com/AksharP5/skillsync/commit/e3d60967eae806f6f455fab3102d5cf74a9a68e3))
* reject unsupported Claude instructions unlink ([#163](https://github.com/AksharP5/skillsync/issues/163)) ([f726618](https://github.com/AksharP5/skillsync/commit/f726618fcc478418c70c2916047424d2529a90d2))
* remove obsolete generated skill packs ([#88](https://github.com/AksharP5/skillsync/issues/88)) ([760abad](https://github.com/AksharP5/skillsync/commit/760abadc188ec416885cd3834d9d83863031eb46))
* report only the assignment generation actually deployed ([#235](https://github.com/AksharP5/skillsync/issues/235)) ([83c009f](https://github.com/AksharP5/skillsync/commit/83c009f7d5e93be653cdae40d74588a34b4efc06))
* report plugin directory read failures ([#185](https://github.com/AksharP5/skillsync/issues/185)) ([34a5858](https://github.com/AksharP5/skillsync/commit/34a585831f97ce29af340d66d33d8018136e390e))
* report source discovery errors before importing skills ([#165](https://github.com/AksharP5/skillsync/issues/165)) ([1431a6a](https://github.com/AksharP5/skillsync/commit/1431a6ad3d013f683ee1b802f5639eea41c3022d))
* restore target state when persistence fails ([#130](https://github.com/AksharP5/skillsync/issues/130)) ([381ea9c](https://github.com/AksharP5/skillsync/commit/381ea9c7630cbde75990577217289d33b570d47a))
* retain target cleanup lease through state publication ([#239](https://github.com/AksharP5/skillsync/issues/239)) ([2b2ea8d](https://github.com/AksharP5/skillsync/commit/2b2ea8d6aa845d192b8f4e9aa2ee188cf93c704b))
* retain the active rollback backup during history pruning ([#246](https://github.com/AksharP5/skillsync/issues/246)) ([3ebd7f2](https://github.com/AksharP5/skillsync/commit/3ebd7f2597ef7b3796956d35d34a6ea947d68f9c))
* retry failed backups after remote skill deletions ([#137](https://github.com/AksharP5/skillsync/issues/137)) ([4f8c02c](https://github.com/AksharP5/skillsync/commit/4f8c02c55a8a85d4ce0336d6f284f7803e23455e))
* show remote instruction disables as pending until applied ([#161](https://github.com/AksharP5/skillsync/issues/161)) ([f6bd744](https://github.com/AksharP5/skillsync/commit/f6bd7444752744f09b26581f498ba73104a03af2))
* skip directories when choosing the service executable ([#157](https://github.com/AksharP5/skillsync/issues/157)) ([c2985f7](https://github.com/AksharP5/skillsync/commit/c2985f7b93c591e10e1dea3a133194b6b0f91f2e))
* stop rewriting unchanged registry hashes so older devices stay in sync ([#250](https://github.com/AksharP5/skillsync/issues/250)) ([a963e06](https://github.com/AksharP5/skillsync/commit/a963e06ebf4cf93aaa89a2cc7625d9a7ebc9af85))
* stop skipping standalone folders during uninstall ([#131](https://github.com/AksharP5/skillsync/issues/131)) ([28a557d](https://github.com/AksharP5/skillsync/commit/28a557d5da1f7031c5553b314c60b51a730a7e93))
* stop sync before committing unresolved Git conflicts ([#84](https://github.com/AksharP5/skillsync/issues/84)) ([8b81705](https://github.com/AksharP5/skillsync/commit/8b8170532160e72912fffd0a90726f7e1c79dd60))
* stop treating plugin and Claude-synced skills as personal skills ([#244](https://github.com/AksharP5/skillsync/issues/244)) ([6c9e17e](https://github.com/AksharP5/skillsync/commit/6c9e17ef4dd499892266fb56fd90a97a98ec6389))
* sync executable permissions in managed skill copies ([#95](https://github.com/AksharP5/skillsync/issues/95)) ([41d150f](https://github.com/AksharP5/skillsync/commit/41d150ffe7a2681c451a5544426a7806f63387df))
* validate saved assignments before deleting vault skills ([#201](https://github.com/AksharP5/skillsync/issues/201)) ([9e34c38](https://github.com/AksharP5/skillsync/commit/9e34c381283bb2795e640dc93ac59d50853ecade))


### Performance Improvements

* bound memory when hashing large copy assets ([#231](https://github.com/AksharP5/skillsync/issues/231)) ([80e0c77](https://github.com/AksharP5/skillsync/commit/80e0c77933bc05f97e7f8e0bf866144586285e74))
* cut large skill matrix rendering time by 99% ([#141](https://github.com/AksharP5/skillsync/issues/141)) ([b297041](https://github.com/AksharP5/skillsync/commit/b297041a928ab4fe746dddfa71c0599c5a83bfbb))
* cut repeated Git path spawns during sync ([#214](https://github.com/AksharP5/skillsync/issues/214)) ([569a5bb](https://github.com/AksharP5/skillsync/commit/569a5bb679a2de5bc83457cdde033af31fd9b77e))
* cut repeated reads when checking installed copies ([#167](https://github.com/AksharP5/skillsync/issues/167)) ([4ef2f76](https://github.com/AksharP5/skillsync/commit/4ef2f76544a2aab7ec517382bc4dd02b1911d78f))
* cut repeated reads when syncing multiple copy targets ([#139](https://github.com/AksharP5/skillsync/issues/139)) ([30fbbef](https://github.com/AksharP5/skillsync/commit/30fbbefbbd9372a4669fadf71edf2db82de664a3))
* index global assignments once per matrix comparison ([#233](https://github.com/AksharP5/skillsync/issues/233)) ([06d47f9](https://github.com/AksharP5/skillsync/commit/06d47f957245ba2052d3d74f232b645d329f7812))
* initialize the vault once when listing devices ([#212](https://github.com/AksharP5/skillsync/issues/212)) ([0811a50](https://github.com/AksharP5/skillsync/commit/0811a5027d2f551ba4bd4c4f9cb1afe9ed407319))
* load interactive prompts only when needed ([#218](https://github.com/AksharP5/skillsync/issues/218)) ([3ce25fc](https://github.com/AksharP5/skillsync/commit/3ce25fccd0b097a9eadcfa613f2f9e611b1d809a))
* read JSON once during vault checks ([#211](https://github.com/AksharP5/skillsync/issues/211)) ([5e450b0](https://github.com/AksharP5/skillsync/commit/5e450b0ddd74935305c4ee9a861d282278ae27bb))
* save multi-skill installs as one validated batch ([#225](https://github.com/AksharP5/skillsync/issues/225)) ([fbb39ce](https://github.com/AksharP5/skillsync/commit/fbb39ce14ad7dd063e524bbabb939cf946afa12a))
* save selected skill removals as one batch ([#232](https://github.com/AksharP5/skillsync/issues/232)) ([aa062f6](https://github.com/AksharP5/skillsync/commit/aa062f6ffc9700043bd5db2454c1ea2037809052))
* scan shared target roots once per observation ([#224](https://github.com/AksharP5/skillsync/issues/224)) ([272bac1](https://github.com/AksharP5/skillsync/commit/272bac1b705ac6cdcd9079fdf9e56ef680890a0a))
* skip unchanged device state writes during sync ([#210](https://github.com/AksharP5/skillsync/issues/210)) ([4c92923](https://github.com/AksharP5/skillsync/commit/4c9292382a846e87e5fd568bad89134df7d4f75d))
* skip unchanged plugin report writes ([#217](https://github.com/AksharP5/skillsync/issues/217)) ([ee6a1f9](https://github.com/AksharP5/skillsync/commit/ee6a1f9edc32bdd3c8f5db94db1f896dc7e62065))
* skip unrelated plugin state for fixed profiles ([#223](https://github.com/AksharP5/skillsync/issues/223)) ([23598c1](https://github.com/AksharP5/skillsync/commit/23598c1c72eb73457a2bb5b86f026f1d838186ab))
* speed up idle sync by skipping redundant scans ([#92](https://github.com/AksharP5/skillsync/issues/92)) ([bdf1e94](https://github.com/AksharP5/skillsync/commit/bdf1e94476620bf6cdb6dd25035ee0fb1a99c458))
* speed up skill hashing in vaults with ignored files ([#173](https://github.com/AksharP5/skillsync/issues/173)) ([5f54eaf](https://github.com/AksharP5/skillsync/commit/5f54eaf0057db8a886c7adfe68a66659f93820d1))
* stop rewriting unchanged skill registries ([#93](https://github.com/AksharP5/skillsync/issues/93)) ([5b64fbc](https://github.com/AksharP5/skillsync/commit/5b64fbc3b4c5ff63da0cc15e9d9847f6f92120c4))

## [0.14.0](https://github.com/AksharP5/skillsync/compare/v0.13.0...v0.14.0) (2026-10-04)


### Features

* share instruction profiles with Cursor CLI ([519a9cc](https://github.com/AksharP5/skillsync/commit/519a9ccec002f9e3ffaba6eee304380e324804ea))


### Bug Fixes

* preserve instructions when recovering broken links ([b1e0586](https://github.com/AksharP5/skillsync/commit/b1e058633669c9daf34584189cc00a823eed28a5))

## [0.13.0](https://github.com/AksharP5/skillsync/compare/v0.12.2...v0.13.0) (2026-10-04)


### Features

* auto-detect Grok Bot skills target ([#70](https://github.com/AksharP5/skillsync/issues/70)) ([e3d53c1](https://github.com/AksharP5/skillsync/commit/e3d53c12f4e4188688e4b48d1add04de061adaca))
* sync global AGENTS.md to Grok Bot ([#72](https://github.com/AksharP5/skillsync/issues/72)) ([dd24ae3](https://github.com/AksharP5/skillsync/commit/dd24ae30a972ba3cfc63eafb9d2abea8e88985f1))


### Bug Fixes

* keep instruction aliases linked when unlinking a path ([#78](https://github.com/AksharP5/skillsync/issues/78)) ([a823348](https://github.com/AksharP5/skillsync/commit/a82334845b6fd711778c7e23dc2f4c52b994eb3e))
* preserve local files when changing sync targets ([#74](https://github.com/AksharP5/skillsync/issues/74)) ([3eb7296](https://github.com/AksharP5/skillsync/commit/3eb729646f39d2ba961be68da3c70120323c12e1))
* stop config fallback and duplicate instruction backups ([#76](https://github.com/AksharP5/skillsync/issues/76)) ([7b5a19f](https://github.com/AksharP5/skillsync/commit/7b5a19ff2c921fdc10321d9bfe763e61b8e07c71))

## [0.12.2](https://github.com/AksharP5/skillsync/compare/v0.12.1...v0.12.2) (2026-09-10)


### Bug Fixes

* stop ignored local files from churning vault history ([#68](https://github.com/AksharP5/skillsync/issues/68)) ([e6619d3](https://github.com/AksharP5/skillsync/commit/e6619d39dc43845c4196d4f14d4b91cbeeb71c7a))

## [0.12.1](https://github.com/AksharP5/skillsync/compare/v0.12.0...v0.12.1) (2026-08-31)


### Bug Fixes

* stop Codex updates from churning vault history ([#64](https://github.com/AksharP5/skillsync/issues/64)) ([bd45168](https://github.com/AksharP5/skillsync/commit/bd45168ab291f39d3f0b57528c11ffa4402b312c))

## [0.12.0](https://github.com/AksharP5/skillsync/compare/v0.11.0...v0.12.0) (2026-08-24)


### Features

* add recoverable sync and read-only checks ([caa5852](https://github.com/AksharP5/skillsync/commit/caa58522e74ad948e3ed7e0bf895c7415570e06f))


### Bug Fixes

* close remaining validation gaps ([#63](https://github.com/AksharP5/skillsync/issues/63)) ([d387781](https://github.com/AksharP5/skillsync/commit/d387781969ca383064e167d51be782fb1044aaa1))
* close sync safety edge cases ([b6358c9](https://github.com/AksharP5/skillsync/commit/b6358c93578826c8af0402371347bb356298b531))

## [0.11.0](https://github.com/AksharP5/skillsync/compare/v0.10.6...v0.11.0) (2026-08-10)


### Features

* propagate new plugins across shared profiles ([#59](https://github.com/AksharP5/skillsync/issues/59)) ([ffd8801](https://github.com/AksharP5/skillsync/commit/ffd8801cf81511b993d2725f763431bae5194e2e))
* sync Codex plugin profiles ([#57](https://github.com/AksharP5/skillsync/issues/57)) ([a3725d6](https://github.com/AksharP5/skillsync/commit/a3725d6568dd995f5782b77af5f8eace0c10da55))

## [0.10.6](https://github.com/AksharP5/skillsync/compare/v0.10.5...v0.10.6) (2026-08-06)


### Bug Fixes

* **cli:** show only skill selection changes ([#54](https://github.com/AksharP5/skillsync/issues/54)) ([9d3f0d7](https://github.com/AksharP5/skillsync/commit/9d3f0d7d2015c3686c1800797159b79c5a311769))
* support symlinked skill directories ([#56](https://github.com/AksharP5/skillsync/issues/56)) ([9277321](https://github.com/AksharP5/skillsync/commit/92773214fff95406ac8f91d53972ab4d7ed7f0c6))

## [0.10.5](https://github.com/AksharP5/skillsync/compare/v0.10.4...v0.10.5) (2026-07-31)


### Bug Fixes

* **cli:** document complete agent setup ([#50](https://github.com/AksharP5/skillsync/issues/50)) ([55df488](https://github.com/AksharP5/skillsync/commit/55df4886b29702ac98ae20849b2635b61aef7e5f))

## [0.10.4](https://github.com/AksharP5/skillsync/compare/v0.10.3...v0.10.4) (2026-07-31)


### Bug Fixes

* retry busy launchd bootstrap ([#48](https://github.com/AksharP5/skillsync/issues/48)) ([3cb07a9](https://github.com/AksharP5/skillsync/commit/3cb07a9a153d39fa729e1988c627994ad303ac32))

## [0.10.3](https://github.com/AksharP5/skillsync/compare/v0.10.2...v0.10.3) (2026-07-31)


### Bug Fixes

* recognize canonical instruction links ([#46](https://github.com/AksharP5/skillsync/issues/46)) ([32132c7](https://github.com/AksharP5/skillsync/commit/32132c75aa9ae2f24eb24beed895dd91e9beab24))

## [0.10.2](https://github.com/AksharP5/skillsync/compare/v0.10.1...v0.10.2) (2026-07-31)


### Bug Fixes

* support symlinked instruction directories ([#44](https://github.com/AksharP5/skillsync/issues/44)) ([8711c3a](https://github.com/AksharP5/skillsync/commit/8711c3a13c02d63a7e51dafa33b199be6cfa0ddc))

## [0.10.1](https://github.com/AksharP5/skillsync/compare/v0.10.0...v0.10.1) (2026-07-30)


### Bug Fixes

* detect Claude from the local executable ([#35](https://github.com/AksharP5/skillsync/pull/35)) ([678b146](https://github.com/AksharP5/skillsync/commit/678b146aa82a265e1fd5b712039965785ae9b03e))
* keep device filesystem paths private ([#37](https://github.com/AksharP5/skillsync/pull/37)) ([627be0d](https://github.com/AksharP5/skillsync/commit/627be0d3e7b923353821ec077d145286e583444b))

## [0.10.0](https://github.com/AksharP5/skillsync/compare/v0.9.0...v0.10.0) (2026-07-30)


### Features

* add per-device instruction profiles ([#33](https://github.com/AksharP5/skillsync/issues/33)) ([1ac7f9e](https://github.com/AksharP5/skillsync/commit/1ac7f9ec0e50e894ba3789a6b5d71cae201f02b8))

## [0.9.0](https://github.com/AksharP5/skillsync/compare/v0.8.0...v0.9.0) (2026-07-30)


### Features

* sync global AGENTS.md ([#30](https://github.com/AksharP5/skillsync/issues/30)) ([6577e7f](https://github.com/AksharP5/skillsync/commit/6577e7fb5de4e7e107a51f5559c633d9ac2d888f))

## [0.8.0](https://github.com/AksharP5/skillsync/compare/v0.7.1...v0.8.0) (2026-07-30)


### Features

* add editable skill matrix ([#28](https://github.com/AksharP5/skillsync/issues/28)) ([5ddee44](https://github.com/AksharP5/skillsync/commit/5ddee441da4f86fd261929de6a32433d2fd055d1))

## [0.7.1](https://github.com/AksharP5/skillsync/compare/v0.7.0...v0.7.1) (2026-07-30)


### Bug Fixes

* make unused skill cleanup presence aware ([#26](https://github.com/AksharP5/skillsync/issues/26)) ([a6e2437](https://github.com/AksharP5/skillsync/commit/a6e2437b4b75923b124bfc5091faeea1706dcd2a))

## [0.7.0](https://github.com/AksharP5/skillsync/compare/v0.6.1...v0.7.0) (2026-07-30)


### Features

* add clean device state and skill matrix ([#24](https://github.com/AksharP5/skillsync/issues/24)) ([4c83cec](https://github.com/AksharP5/skillsync/commit/4c83cec1f9b3fddfb1380caf1da1849ccd23bc75))

## [0.6.1](https://github.com/AksharP5/skillsync/compare/v0.6.0...v0.6.1) (2026-07-30)


### Bug Fixes

* include executable path in macOS service environment ([#22](https://github.com/AksharP5/skillsync/issues/22)) ([a584957](https://github.com/AksharP5/skillsync/commit/a58495702784b6a1f46ec0b41f39af39c274c880))

## [0.6.0](https://github.com/AksharP5/skillsync/compare/v0.5.1...v0.6.0) (2026-07-30)


### Features

* add cross-device skill management ([#16](https://github.com/AksharP5/skillsync/issues/16)) ([51b5525](https://github.com/AksharP5/skillsync/commit/51b55254a0462cd34391ce46d962d5cba8329738))

## [0.5.1](https://github.com/AksharP5/skillsync/compare/v0.5.0...v0.5.1) (2026-07-29)


### Bug Fixes

* stop daemon heartbeat commits ([#14](https://github.com/AksharP5/skillsync/issues/14)) ([5aae857](https://github.com/AksharP5/skillsync/commit/5aae8575db8f60c821a2050b9f0bdf61322de8f6))

## [0.5.0](https://github.com/AksharP5/skillsync/compare/v0.4.0...v0.5.0) (2026-07-02)


### Features

* generate visual skill groups and packs ([449698e](https://github.com/AksharP5/skillsync/commit/449698e7f9826cdc383f406bab8a68839eac62cb))


### Bug Fixes

* use correct relative links in group pages ([72e78e6](https://github.com/AksharP5/skillsync/commit/72e78e6306c1bb9313a4ee7fcdaa164d53de8de5))

## [0.4.0](https://github.com/AksharP5/skillsync/compare/v0.3.2...v0.4.0) (2026-06-03)


### Features

* show managed projection paths ([5c40162](https://github.com/AksharP5/skillsync/commit/5c40162899d5f2e2528f37170f33abc797973845))
* support device-global skill installs ([5056970](https://github.com/AksharP5/skillsync/commit/505697018bc62708a5181c9bf49f9146ea2b066f))

## [0.3.2](https://github.com/AksharP5/skillsync/compare/v0.3.1...v0.3.2) (2026-06-03)


### Bug Fixes

* recover existing skill projections ([83cd43c](https://github.com/AksharP5/skillsync/commit/83cd43cfc004539c0b774c983f44800a978e350d))

## [0.3.1](https://github.com/AksharP5/skillsync/compare/v0.3.0...v0.3.1) (2026-06-03)


### Bug Fixes

* retry vault push after pulling remote changes ([6d4b749](https://github.com/AksharP5/skillsync/commit/6d4b7490644be71425a5285ebaa48ddf9c266ba2))

## [0.3.0](https://github.com/AksharP5/skillsync/compare/v0.2.1...v0.3.0) (2026-06-03)


### Features

* handle same-name import conflicts ([39bb602](https://github.com/AksharP5/skillsync/commit/39bb6022d23af7068fcf02cd97f9397d4a881dc8))
* import codex and opencode skills ([#7](https://github.com/AksharP5/skillsync/issues/7)) ([c9e39ab](https://github.com/AksharP5/skillsync/commit/c9e39ab00c7105edebcd7b6e090a1ebd85d7d9c9))

## [0.2.1](https://github.com/AksharP5/skillsync/compare/v0.2.0...v0.2.1) (2026-06-03)


### Bug Fixes

* reconcile detected local skills in ui ([9d3bd2e](https://github.com/AksharP5/skillsync/commit/9d3bd2e611527381d7359cb6acc319c1dc0b045f))

## [0.2.0](https://github.com/AksharP5/skillsync/compare/v0.1.3...v0.2.0) (2026-06-03)


### Features

* add installed skills management ([2ffbf8a](https://github.com/AksharP5/skillsync/commit/2ffbf8aea5c6b89c8e95df6ab006308480ccb2c0))

## [0.1.3](https://github.com/AksharP5/skillsync/compare/v0.1.2...v0.1.3) (2026-06-03)


### Bug Fixes

* improve interactive skill browser ([3d316cf](https://github.com/AksharP5/skillsync/commit/3d316cf2384dacb0aca2059f273b0072020f1e8e))

## [0.1.2](https://github.com/AksharP5/skillsync/compare/v0.1.1...v0.1.2) (2026-06-03)


### Bug Fixes

* choose vault mode during interactive setup ([fafb3f5](https://github.com/AksharP5/skillsync/commit/fafb3f56e72be9f6fb9e1c8e1f8c284446b7c3c3))

## [0.1.1](https://github.com/AksharP5/skillsync/compare/v0.1.0...v0.1.1) (2026-06-03)


### Bug Fixes

* clone vault repositories over https ([538df7e](https://github.com/AksharP5/skillsync/commit/538df7ec4320ac81b2a11d40c4cf30f27b1499d0))

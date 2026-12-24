import { createHash } from "node:crypto";

import { expect, test } from "bun:test";

import { V07_NONFIGHT_SETUP_ARTIFACT, type INonFightCandidatePolicy } from "../../src/ai/setup/setup_ship";
import { evaluateSetupPair } from "../../src/simulation/optimizer/v0_7_setup_overnight";

const REPLAY_SEEDS = [2147598935, 2147640168, 2147790257, 2147831490] as const;
// Re-pinned with the 2026-08-14 aura/battle-engine batch: the full-trace digest moves with any
// intended combat-behavior change; this run's traces were reviewed green across the suite.
// Re-pinned 2026-08-14 for the Griffin/Ogre Mage balance pass (Griffin steps 5.5 -> 4.5, Ogre Mage
// hp 58 -> 60 and armor 19 -> 20). Both are fielded across the seeded draws, so any trace holding
// one diverges from that point on. Two isolated runs reproduced this value byte-identically.
// Previous approved digest: 331591f5d47475e7a821d4a21f226ac94304d789381e59f2fe0ef038f2b93874
// Re-pinned 2026-08-15 for two ENGINE damage fixes: Deep Wounds is applied once instead of twice (the
// attack handler and Double Punch each folded 1 + power/100 into the ability multiplier that
// calculateAttackDamage then applied again, so wounded stacks took (1 + p/100)^2), and Through Shot now
// prices its pierce with the ATTACKER's team synergy instead of the defender's. Both change real damage, so
// every seeded trace holding a Deep Wounds carrier or a Through Shot shooter diverges from that point on.
// Two isolated runs reproduced this value byte-identically.
// Previous approved digest: 7a2f5efd2cc176321441766570bfe944976d7ca9d826a58f14a3c418ec08596f
// Re-pinned 2026-08-16 for the squared ranged falloff: the bands are now squares of WHOLE cells
// (the fractional shot_distance stat is floored on the board) measured in king moves, and the band's
// last cell keeps full strength, so every seeded trace holding a shooter diverges from its first shot.
// Two isolated runs reproduced this value byte-identically.
// Previous approved digest: 11d24bcbfe0ac4a3ed9656efb33889ba831679cbb0ae4a5e11271afe5eb8d1a9
// Re-pinned 2026-08-22 for a poison + Abomination balance pass: Venom Cloud's on-hit share 30 -> 20,
// the poison stack share 70% -> 50%, Abomination hp 600 -> 550 and armor 50 -> 49. Abomination is
// fielded across the seeded draws and the Wyvern's aura prices real damage, so any trace holding
// either diverges from that point on. Two isolated runs reproduced this value byte-identically.
// Previous approved digest: 2d3e9727f3c79de48196b3d48a35c7855dab172406739a942c9afdc2d69ec2ed
// Re-pinned 2026-08-25 for the mounted class shipping 2x1 (Point X3): Griffin, Wolf, White Tiger,
// Unicorn, Mantis, Pegasus, Manticore, Nightmare, Centaur, Wolf Rider, Nomad, Hyena and Wyvern now
// declare footprint 2x1 with the size-2 art tier in creatures.json. Mounted stacks are fielded across
// the seeded draws, and a two-cell body changes placement, pathing and adjacency from the first lap, so
// every trace holding one diverges from its placement on. Two isolated runs reproduced this value
// byte-identically.
// Previous approved digest: 5d5b7a69138fa716091e005b8850228e1118adbcc7264742a8a72b20bfa11a47
// Re-pinned 2026-08-26 for the DEPLOYED wait-scorer default: v07BakedWaitWeights now resolves to
// SIDE_2X1_WAIT_WEIGHTS_2026_08_26 (owner sign-off; confirmed 58.30% vs shipped on 1,500 fresh-seed
// pairs), so every v0.7-lineage seeded trace re-times its waits. Two isolated runs reproduced this
// value byte-identically.
// Previous approved digest: 3735bb4d7dd68666c98600f0d569dc2b9c8de1845cdfc54244b094d352b1ba50
// Re-pinned 2026-08-29 for a Unicorn balance pass: armor 23 -> 24 (owner request). Unicorn is a Nature
// level-3 mounted stack fielded across the seeded draws, and armor is read on every incoming hit, so a
// trace holding one diverges from the first blow struck against it. Two isolated runs reproduced this
// value byte-identically.
// Previous approved digest: 16bdeb8e89b6705d7c08f18bc7c7fde614f47be7c57e3c64591571b8f07e8f7f
// Previous approved digest: ebc718ae48eb24ad1ce2f7240b7c055a8dcc71058f1772b88d230d132d78492a
// Re-pinned 2026-09-13 for an Abomination balance pass: hp 550 -> 500 (owner request). Abomination is
// fielded across the seeded draws and its hp decides when each wound kills, so any trace holding one
// diverges from its first wound on. Two isolated runs reproduced this value byte-identically.
// Previous approved digest: c10760dc2f4cd31ad40a58886582fe10e6f856ae024c9dcf3b77732ceef7b061
// Re-pinned 2026-09-13 for a second Abomination balance pass: armor 49 -> 45 (owner request). Its armor
// prices every hit it takes in the seeded draws, so the trace diverges from its first wound on. Two runs
// reproduced this value byte-identically.
// Previous approved digest: 5b42ca8c8d93a8c00e98a448074bdc374e5c6895418146d9ff2e182c5522f17b
// Re-pinned 2026-09-18: Stun Aura taken off the Abomination (owner, "for now"), so allies standing in its
// field no longer roll a stun on their hits and the seeded traces diverge from the first exchange on. Two
// isolated runs reproduced this value byte-identically.
// Previous approved digest: 3a50d04db5eb08aa9e3c64326f1676e490ccbb7c42908c99289d3c584ed7d29b
// Re-pinned 2026-09-19 for a Trent balance pass (owner request): its own vines are now FREE to walk (was
// half a step per vined cell) and its base steps drop 3.9 -> 2.9. Trent is fielded across the seeded draws
// and its steps decide every move it makes, so any trace holding one diverges from its first move on. Two
// isolated runs reproduced this value byte-identically.
// Previous approved digest: f6eac4417823a2721740915c73a90fd9ca889125fceb78570717ac616102db3b
// Re-pinned 2026-09-20: Blindness now rides the blow its owner STRIKES as well as the one it answers
// (owner request), so a Unicorn that opens an exchange blinds the target it hits. Unicorn is a Nature
// level-3 stack fielded across the seeded draws, and a blinded stack forfeits its turn, so any trace
// holding one diverges from its first attack on. Two isolated runs reproduced this value byte-identically.
// Previous approved digest: 391bb66a51a2a5384211593c161152f502be220a77ddc006a478662383b4dd73
// Re-pinned 2026-09-20 for a Goblin Knight / Crusader balance pass (owner request): Goblin Knight loses
// Wardguard and goes hp 85 -> 100, steps 5.1 -> 4.9; Crusader goes steps 5 -> 4.8. Both are level-3 stacks
// fielded across the seeded draws, and steps decide every move while hp decides when each wound kills, so
// any trace holding either diverges from its first move on. Measured in a clean worktree at HEAD with ONLY
// creatures.json changed (a peer had unrelated WIP in the shared tree): the digest is green at HEAD and two
// isolated runs reproduced this value byte-identically.
// Previous approved digest: dae4aa5cd272b91496c09b869276e9a025dd9a567214597109058c13ce838392
// Re-pinned 2026-09-20 (owner walk-back): Goblin Knight's steps go back 4.9 -> 5.1 — hp 100 and losing
// Wardguard from the pass above stand. Goblin Knight is a level-3 stack fielded across the seeded draws
// and steps decide every move, so any trace holding one diverges from its first move on. Measured at a
// clean HEAD with only this one-line change; two isolated runs reproduced this value byte-identically.
// Previous approved digest: d58a6db6df70cbfbd90b33ed893dccb86108c50f864bbfec3970060776f2f35c
// Re-pinned 2026-09-21 for a Goblin Knight balance pass (owner request): attack_damage_max 18 -> 17.
// Goblin Knight is a level-3 stack fielded across the seeded draws and its damage roll decides when
// each wound kills, so any trace holding one diverges from its first landed hit. Measured at a clean
// HEAD with only this one-line change; two isolated runs reproduced this value byte-identically.
// Previous approved digest: 80b1633a7a6b4cf9fb91657c80ba5d2f331bcc7cbd9492d610f1212f57a058b7
// Re-pinned 2026-09-24 for the Knowledge Base audit fixes (server docs/ENGINE_ISSUES.md G8, G9): a hit the
// protected unit's Water Shield absorbs is no longer redirected onto the Abomination, and Flesh Shield's
// absorbed share no longer rolls Break a second time — Break draws its RNG only when its chance is above 0,
// so dropping that roll shifts the seeded stream from the first Flesh Shield absorption on. Bisected: every
// other audit fix leaves this digest unchanged. Two isolated runs reproduced this value byte-identically.
// Previous approved digest: e1b08d3259ddaf10680391606a1c668e2d6ff8e7d7e2091b03389f990669c8a9
// Re-pinned 2026-09-25: Unicorn hp 70 -> 75, and Flesh Shield is sampled at the landing cell.
// Unicorn is fielded across the seeded draws, and a different absorption changes the trace from
// the first exchange on. Verified against this tree.
// Previous approved digest: 8fcbcc222394d36d7f012ca5f8dc676ba8eb124d2f8149864b6ccafd1a384655
// Re-pinned 2026-09-25: Unicorn melee damage 11-15 -> 12-16. Unicorn is fielded across the
// seeded draws, so the new roll changes the trace from the first landed hit.
// Re-pinned 2026-09-28: Dulling Defense riding the knight's own blow (6e4f86d) changes landed
// damage in the seeded fights, and corner shooters against splashless enemies (1c9f1f03) move
// the setup the trace fights from. Both are reviewed mainline behavior changes.
// Re-pinned 2026-10-02: Blacksmith exp 9.5 -> 8.8 (3ed15b6), Castling's one-cell-wider swap
// reach (253a2e5), and Small Specie dodging level-4 attackers only (66ae0fed) each move the
// setup trace the resolver replays.
// Re-pinned 2026-10-03: Amulet of Resolve adds 25% mind resistance and id 11 becomes two
// deployed one-hit barrels. These seeded fights include the affected artifacts; two isolated
// runs reproduced the new trace, and the committed pre-change source reproduces the prior digest.
// Previous approved digest: e73312e64d106a395a55ad53532de4f2f88534db782c382e3a793720beeebd6d
// Re-pinned 2026-10-04: the opt-in v0.7 setup search extensions — material arbitration
// (e067d75), public formation support and dispersion (ec1700f), own-army role search plans
// (7bdb3a9) — move the seeded setup traces even before their gates are enabled. Two isolated
// runs reproduce the new trace; the fcfd347 source reproduces the prior digest.
// Previous approved digest: d327ffd27f762e9c74261717eea8d9e575890665aab0ddbc4986c00ce5c3cb47
// Re-pinned 2026-10-04: the barrel-aware a19 work — artifact barrels reserving their neighbourhood
// during deployment (d9cb151), the opt-in ranked role candidate (5f44d114), regenerative-artillery
// damage plans (754dd960), public barrel target coverage (42f30c6) and a19 screening behind barrels
// (df07612) — each moves the seeded setup traces. Two isolated runs reproduce the new trace, and CI
// (which checks out the pinned submodule directly) received the same digest byte-for-byte.
// Previous approved digest: d1aab87bed24cbd7a6e26a3c824504819639631057b28e98c869377aba922ee3
// Re-pinned 2026-10-13 for Arachna Queen armor 35 -> 40 (561639d). The frozen 4a2bb2e
// source still reproduces the prior digest; only creatures.json changes between those commits.
// Two fresh runs reproduce this digest with zero rejected actions in all eight fights.
// Previous approved digest: ca158ed411bbd95b0391bd67a55b6ddeddd6e5d2fc202ac070db5be92c21b44d
// Re-pinned 2026-10-13 for Predatory Assimilation's direct-hit poison. The prior armor-only
// revision passes the previous digest; the poison changes the seeded combat traces.
// Two isolated runs reproduce this digest with zero rejected actions in all eight fights.
// Previous approved digest: debd6769f2961bfeae111d859aac0ac52a9bcf1666e2b54f319bff5045305f85
// Re-pinned 2026-10-13 for Barrel Barricade collision on non-barrel maps. The prior grid source
// reproduces the old digest; only the two normal-map fights at seed 2147640168 change. Two isolated
// corrected runs are byte-identical, with zero rejected actions across all eight fights.
// Previous approved digest: be18d60390a885664fda366264f653c56097838c5e5bc3411402fa32d5061a74
// Re-pinned 2026-10-14: Tome of Amplification is tier 1 at 40%, and tier-2 id 10 is retired.
// Seeded setups can draft it as a tier-1 artifact, and the weaker buffs change the combat traces.
// Two runs of that tree reproduced this digest byte-identically.
// Previous approved digest: 84e8cbcb4be169a34bc510c7c334cf3a14a7ef5e6c0c52dfc4eef080c1593bc2
// Re-pinned 2026-10-14: Aegis of the Arcane joined the live tier-2 pool, and a merge keeps the
// deleted stack's remaining spell charges. Seeded setups can draft the new artifact, and the
// charge fix changes combat traces. Two runs reproduced this digest byte-identically.
// Previous approved digest: 2b0b1de14709f12542a68ee29f8911acc6eb4cf53ab5d3a60bcd11d08368dcf2
// Quiver of Echoes adds a live Tier-2 draft option (2026-10-14). Two isolated runs reproduce this digest;
// removing only that option from the live lists restores the previous digest exactly.
// Previous digest: 0c89c8d9586bec1f697581a8a99ffbff62887c9c809817ce14ba37dcca0c781b
// Re-pinned 2026-10-14 after the Rime Charm tier migration and Gravechain joining the live Tier-2 pool.
// Two isolated runs are identical with zero rejected actions. A clean d2181a2 archive without Gravechain
// reproduces 0797770ee08f12bbd08377557149b48c92a8a5181460406b54f0deadab8ca9f5; adding Gravechain changes
// only the two normal-map fights at seed 2147640168. Previous pinned digest: 8a627bec8c276376a0ad66277c6b7c9acd13d5cc7052680266d97a99e0400729.
// Last Fuse joins the live Tier-2 pool (2026-10-14), changing seeded draft offers and combat.
// Two runs produce identical traces; excluding only Last Fuse from the live pool restores the previous digest.
// Previous digest: ece87aaa802fd7e723474b9b7e2836b72681e04d8fbee8b997e774c00b834119.
// Re-pinned 2026-10-16: Last Fuse uses 25% fatal damage and a 25-per-attacker-power floor.
// Two isolated runs agree; committed pre-change sources reproduce the previous digest.
// Previous digest: 56d0eda79d1ed104652b7255d95252c8702d4413a8883d05121addb26f5c8b0b.
// Re-pinned 2026-10-18: Arachna Spider attack 20 -> 31 and damage 27-39 -> 55-70 (184fed4a).
// Restoring only that creatures.json reproduces the prior digest. Two isolated runs reproduce this
// digest with zero rejected actions in all eight fights.
// Previous digest: 84304ae47731629d3ee488944fad7ff0eefb305e40f4a58f09d5af3adbbad846.
// Re-pinned 2026-10-23: Crusader's Sharpened Weapons now blesses the whole army instead of a local aura.
// Two isolated runs match with zero rejected actions; the committed engine reproduces the previous digest.
// Previous digest: 8e856328c77432416e1e39f2257b0c544f9290bae9d143428d57cde36912d228.
// Re-pinned 2026-10-24: Crusader damage 12-20 -> 13-20. Two isolated runs reproduce this digest.
// Previous digest: 6a4b3e3de96be982e1ac7fa11e65b5b2557b0783c61efc0ade946d682552d03b.
// Re-pinned 2026-11-03 for the requested Arbalester attack, Crusader armor, Wandering Mage XP and
// Leprechaun army blessing changes. Two isolated runs agree, with zero rejected actions in all eight fights.
// Previous digest: 7dae00c1d34d6ff3f18a1629ca5e9010c81d6f981e00d48290d77c50e14f1573.
// Re-pinned 2026-11-04 for the requested Crusader damage increase from 13-20 to 15-20.
// Two isolated runs agree. Previous digest: fa5b3e2df22860366e14f423cf2db7ceb264ebdadf180971344ae9738bae650d.
// Re-pinned 2026-11-05 for the requested Battle Mage health reduction from 12 to 11.
// The 12 HP control reproduces the previous digest. Two isolated 11 HP runs agree with zero rejected
// actions; only the pair at seed 2147598935 changes.
// Previous digest: b41a67d7a59270b3fd6054d08db2cca146ec58623638a2a9fe93a00f6c26e321.
// Re-pinned 2026-11-05 for Abomination armor 45 -> 47, Healer 12 -> 13 and Blacksmith 10 -> 11.
// An in-memory old-armor control reproduces the previous digest; two new-armor runs agree with zero
// rejected actions across all eight fights. The Battle Mage health change above remains included.
// Previous digest: 38bdbe1d4e533c937285d6abd9abd3cc0ea66d89a6b0b8200c7d0ed6d96680e2.
// Re-pinned 2026-11-19 for Mermaid/Satyr/Healer/Abomination HP buffs, Blacksmith armor +1,
// and Hydra HP -10/armor -1. The in-memory old-stat control restores the previous digest;
// two new-stat runs agree with zero rejected actions across all eight fights.
// Previous digest: a0402edc4096ef6abcb089494176996c3970d99934c70d6f1fb0719b2a8afacf.
// Re-pinned 2026-11-19 for Battle Mage armor 9 -> 8 and max melee damage 5 -> 4. The old-stat
// control restores the previous digest; two new-stat runs agree.
// Previous digest: e9da2d3035da5538cf41c7f0a12ef60bfcbeb802bbd16e0b3d9d8a866abbeb5a.
// Re-pinned 2026-11-25 for Deep Wounds Level 2 power 13 -> 10 and Level 3 21 -> 15 (owner request).
// The old-power control restores the previous digest; two new-power runs agree, with zero rejected
// actions across all eight fights.
// Previous digest: b3a86ddadb52d118d1c3312e4b481db4c4daa3bc140c443f5192d5dc8c2c0600.
// Re-pinned 2026-12-01 for Battle Mage health 11 -> 10. The 11 HP control reproduces the previous digest.
// Both seats at seed 2147598935 change. Two independent runs agree with zero rejected actions.
// Previous digest: 057852b507a8f5e6345cc57696094d674659eeb2230e966348e9a673e829527f.
// Re-pinned for Abomination health 525 -> 530 and armor 47 -> 48. The old balance restores the
// previous digest. Two runs at the new balance agree with zero rejected actions in all eight fights.
// Previous digest: 1fcf1f04a5f0fae77f469bffa674cec547ae14aa5307b60cd0d1d971ef20a651.
// Re-pinned 2026-12-23 for Goblin Knight health 100 -> 95 (owner request). The 100 HP control reproduces the
// previous digest. Two runs at 95 HP agree with zero rejected actions in all eight fights.
// Previous digest: 87bed539e446ae9cb2cf7d84f1d43cf2194717a951491e37e185bc1c3712b304.
const EXPECTED_REPLAY_SHA256 = "4071ad9a9e8d2865218aa567e5e9ac1ffd959d548edabf811ae7fb3017be73f5";

test("the shared production resolver preserves the terminal setup guard's full-trace replay digest", () => {
    const previousGate = process.env.V07_PLACEMENT_REVEAL;
    process.env.V07_PLACEMENT_REVEAL = "on";
    try {
        const policy: INonFightCandidatePolicy = {
            id: "c77bae00-909a-4095-bb12-27dbe9b796bb/pass-11/synergy/situational",
            ...structuredClone(V07_NONFIGHT_SETUP_ARTIFACT.policy),
        };
        const pairs = REPLAY_SEEDS.map((seed) => evaluateSetupPair(policy, seed)).sort(
            (left, right) => left.seed - right.seed,
        );
        expect(createHash("sha256").update(JSON.stringify(pairs)).digest("hex")).toBe(EXPECTED_REPLAY_SHA256);
    } finally {
        if (previousGate === undefined) delete process.env.V07_PLACEMENT_REVEAL;
        else process.env.V07_PLACEMENT_REVEAL = previousGate;
    }
}, 30_000);

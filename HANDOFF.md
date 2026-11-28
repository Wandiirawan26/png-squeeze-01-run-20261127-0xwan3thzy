# HANDOFF — PNG-SQUEEZE-01-RUN-20261127

**Status: SIAP SUBMIT** (code committed locally; GitHub repo + push + bundle
still need the parent agent — `gh` is not logged in here, no remote exists).

## Entry
- Local repo: `~/workspace/makefun/entries/png-squeeze-01-run-20261127/`
- HEAD: `ad2c006` — "PNG squeeze: lossless compressor with optimal-parsing DEFLATE"
- Files: `main.ts`, `lib.mjs`, `deflate.mjs`, `LICENSE` (MIT),
  `.makefun/freshness.json` (anchor `34ca90b35aaf40af798aa171c96753e0eb398731`,
  drand round 34341149), `.makefun/owner.json`
  (`{"wallet": "8LxwrwQx6VUBo1xyCt4H8jqTZnZgFDTNNgMBtJtZwV6L"}`).
- Repo size: 89,670 bytes total (limit 1,048,576). Source 43,351 bytes.
- Account: `@0xwan3thzy`, GitHub `Wandiirawan26`, payout Solana
  `8LxwrwQx6VUBo1xyCt4H8jqTZnZgFDTNNgMBtJtZwV6L`, referral `92g031rs`
  (never `r/0h2zmzc4`).

## Practice-set score (kit scorer, 28 Nov 2026)
- **Total: 741,661** — passed 1, answered 8/8, all lossless-exact.
- House baseline fixed-paeth: 420,399. Reference house ≈ 760–790k.
- Per instance (bytes / scale_bytes / points):
  - i001 flat: 11,677 / 13,547 / 758.673
  - i002 rich: 48,790 / 55,063 / 742.612
  - i003 alpha: 97,850 / 107,892 / 728.716
  - i004 grey: 101,310 / 110,521 / 722.226
  - i005 flat: 15,676 / 18,669 / 773.532
  - i006 rich: 160,787 / 185,295 / 754.842
  - i007 alpha: 60,748 / 64,285 / 703.343
  - i008 grey: 23,482 / 26,807 / 749.347

## Runtime & determinism
- Full practice run: 44.4 s and 46.9 s on two runs (budget 60 s, 1 CPU).
  Margin ~13–15 s on this VM; the grader's CPU speed is the main unknown.
- Determinism verified: two runs wrote byte-identical outputs
  (`/tmp/out8` == `/tmp/out9`).
- No clock reads, no randomness, no env-based variation in the entry code
  (only `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` overrides). Fixed work
  budget throughout.

## How it works
- `lib.mjs`: PNG decoder (types 0/2/3/4/6, unfilter); per-image form
  screening — palette (count/luminance order) for ≤256 colours, grey
  (type 0/4), RGB/RGBA (type 2/6) with tRNS key; per-row filter choice
  among fixed 0/1/2/4, minsum, pairs, brute-force (each weighed by zlib).
- `deflate.mjs`: hand-written DEFLATE — lazy LZ77 + optimal-parsing DP
  (2 passes, per-block dynamic Huffman, fixed 200 KB blocks), zlib wrapper.
  Cost model chosen from the image itself: few colours (≤10,000) →
  lazy-parse init + chain 128; many colours → histogram init (accurate
  literal costs, neutral length/distance costs — a lazy init biases the DP
  toward the greedy parse's short matches) + chain 16. Near-stride
  distance candidates (stride ±2 + runs 1–3) only for few-colour images
  without an alpha channel (with alpha the stride match rarely holds and
  misleads the DP; for many-colour images the gain is tiny vs the cost).
  Output is min(own optimal deflate, Node zlib level 9) per instance.
- Key findings during development: optimal parsing is the gap vs zopfli
  (encoder verified fine by re-encoding zopfli's tokens); NICE_LEN=258
  (not 128) matters; stride±2 band is as good as ±16 at half the time;
  2×/3× stride multiples cost ~14 s for ~50 bytes/instance — dropped.

## Still needed (parent agent)
1. Create the GitHub repo under `Wandiirawan26` and push HEAD `ad2c006`
   (`gh` is not logged in in this session; no remote configured).
2. Bundle with `--bundle` and `--muse-usage` (a Muse subagent cannot
   attach its own usage rows / bundle itself — the top-level parent
   attaches rows and bundles).
3. Run `check`, then submit before **29 Nov 2026 12:00 WIB**.

## Notes / risks
- Score 741,661 is below the reference-house range (760–790k) but far
  above the baseline (420,399), so it qualifies for a prize if all 8
  final instances are answered. The remaining gap to zopfli-level is
  mostly in DP token generation on flat/palette images (i001 still ~9%
  above zopfli 1-iter) and block splitting (fixed 200 KB blocks).
- The final scored set is drawn from drand round 34375212 after the
  deadline; practice themes (flat/rich/alpha/grey) are the same generator,
  so the practice score should transfer roughly, but per-instance results
  will vary.
- Do NOT use session `7dee0b1e` as `--session`. Do NOT re-download the kit.
  No external binaries are used by the entry.

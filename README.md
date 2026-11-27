# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Depars7/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Depars7/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG optimizer for 1280x720 RGBA screenshots (make.fun
`png-squeeze-01-run-20261127`). One program, `main.ts`, answers all 8
instances of a set in a single run.

## How it works

1. **Decode** the stored PNG to RGBA (own decoder, all colour types the
   contest reads).
2. **Reduce the colour form**: a palette (by count or by luminance) when the
   image holds at most 256 colours; grey / grey+alpha when every pixel is
   grey; RGB / RGBA otherwise; a single fully-transparent value is keyed by
   tRNS instead of an alpha channel when the image allows it.
3. **Pick each row's filter** (None / Sub / Up / Average / Paeth) by fixed
   filter, minimum-sum heuristic, or brute force weighed by zlib after the
   32 KiB before it. Every form/filter pair is screened by zlib level 6 and
   the smallest wins.
4. **Deflate** the winner with an optimal-parse encoder in the manner of
   zopfli: hash-chain LZ77 (search effort follows the data's size) returning
   a Pareto frontier of up to 4 match candidates per position, one optimal
   parse under the fixed Huffman costs plus four refinement parses under
   the dynamic lengths each parse's frequencies give, then the token stream
   split into blocks by cost — split points every 128 tokens, recursion
   depth 2, each candidate split weighed by the exact bit cost of the two
   blocks it makes — and each block written with whichever of fixed or
   dynamic Huffman (length-limited to 15 bits) is smaller — and keep
   whichever of that or zlib level 9 is smaller.

## Properties

- Deterministic: two runs write byte-identical outputs. The search effort
  follows the data's size, never the wall clock — the program reads no clock.
- Self-contained: `main.ts` only, Node 22 built-ins, nothing installed, no
  network, no files outside `/input`, `/output` and the program itself.
- Repository: `main.ts` + `LICENSE` (MIT) + this README, well under the
  1 MiB limit.

## Practice-set result (kit scorer, 27 Nov 2026)

- Total **745,639** (house baseline fixed-paeth: **420,399**; reference
  compressor: ~760–790 per instance). All 8 instances answered, exact.
- Per instance: i001 755,327 · i002 744,113 · i003 728,339 · i004 745,431 ·
  i005 787,566 · i006 730,110 · i007 718,889 · i008 755,341.
- Two runs write byte-identical outputs. One run takes ~51 s wall on one
  core (60 s wall budget); the program reads no clock.

## Local test (practice set)

```sh
mkdir -p out scores
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
MAKEFUN_OUTPUT_DIR=out MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
  MAKEFUN_SCORES_DIR=scores node <kit>/program/scorer/score.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=msejxs9e&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>

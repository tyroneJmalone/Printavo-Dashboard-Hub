# SepScope localized underbase: review of small warnings

Reviewed the three small "needs review" regions the localized detector (v1)
raised on the SHA-pinned 13-file fixture archive. Each region was re-measured
at 800 dpi (4× the 200 dpi measurement resolution) against the colour and
underbase plates, before any detector change. No artwork, archive, Printavo,
Dropbox or other external data was written.

## Findings

| File | Ink / location | v1 result | 800 dpi evidence | Cause |
|---|---|---|---|---|
| `-22906 LC OUTPUT 1.ai` | Green 554 C, the "A" in CONTRACTORS | flag, 13.1pt² | Uniform base choke ≈0.55pt (median base-edge depth). The thin left diagonal and crossbar are ≤1.37pt wide (max half-width 0.685pt); no unbased pixel is deeper than 0.75pt from the colour edge. The thick right stroke keeps its base. | One 200 dpi pixel at EDT √10 = 3.16px exceeded the 3.08px allowance (0.75pt + 1px). Distance-transform quantization, not interior omission. |
| `-22906 LC OUTPUT 2.ai` | Gold 7409 C, same "A" | flag, 13.1pt² | Identical geometry to OUTPUT 1 (same layout, different ink). | Same as above. |
| `#22541 B REVISED OUTPUT.ai` | Pink 1777 C, petal tip | flag, 3.4pt² | Choke ≈0.40pt (0.375pt model). Unbased pixels are a tapering hairline tip, max half-width 0.60pt; none deeper than 0.75pt from the colour edge. | The 2px diagonal taper touched its petal only at a pixel corner. 4-connected labelling detached it as a 26px "wholly missing" component, triggering the small-type rule. Under 8-connectivity it belongs to a 10,214px petal that is 0.4% unbased with zero interior pixels. |

All three are consistent with the files' declared trap technique (51/52 knockout
strokes at 0.75pt, `UNDERBASE_CHOKE_PER_OBJECT` pass): features narrower than
twice the choke lose their base. That is the physical trap allowance, not
missing artwork. A base remnant under these hairlines would be ≤0.3pt wide,
narrower than a 160-mesh base can hold.

The detector's interpretation of "approved" here is the files' own production
setup and historical pass. Shop staff have not separately signed off on these
specific regions.

## Detector change (local underbase v2)

- Artwork components and missing regions use 8-connectivity.
- Interior ("core") evidence must reach the existing 4px raster-speck floor.

Unchanged: 0.75pt edge allowance, +1px raster allowance, 2pt² minimum region,
4pt² failure area, small-type "mostly missing" rule, whole-colour unbased note.

## Verification

- E&D "hardscape" negative fixture (opt-in `SEPSCOPE_DEFECT_FIXTURE`, read from
  development storage): still 9 failures and 0 flags. Restoring only those
  letters' base still clears.
- All 13 fixtures: 0 failures. 0 flags on the three reviewed files (others were
  already 0). Hashes are verified against the manifest.
- New synthetic tests: (1) a diagonal hairline taper stays part of its shape,
  while a detached object is still flagged. (2) A one-pixel core excursion is
  ignored, while a multi-pixel widening still flags and a wide unbased stroke
  still fails.
- Consultant baseline (20) and worker boundary tests (7) pass.
- Results carry `version: 2`. Automation eligibility accepts any integer version
  ≥1, so clean v1 results stay accepted as before. The versions differ only
  in raster connectivity and core-speck handling. Stored
  results are not rewritten. The v1 flags on these files remain in history
  until the files are re-inspected.

## Residual limits

- 8-connectivity can merge a missing letter with an adjacent based letter
  when they touch diagonally at 200 dpi. That letter then needs interior
  evidence rather than the "mostly missing" rule. The hardscape fixture still
  fails all 9 letters. Tightly kerned script lettering is not represented in
  the corpus.
- A genuinely unbased stroke ≤1.5pt wide is indistinguishable from choke loss
  at this allowance by design. Whether such hairlines need base is a shop
  decision. The detector does not infer it.

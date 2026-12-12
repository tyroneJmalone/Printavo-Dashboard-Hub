---
name: SepScope localized underbase defects
description: Expected behavior for deliberately removed portions of underbase
---
The user expects missing underbase beneath a portion of an otherwise based
ink to fail inspection, including a missing word in a small tagline.

**Why:** They deliberately removed the base beneath “hardscape” in the E&D
Landscaping artwork as a negative test; a high whole-ink coverage percentage
does not meet that expectation.

**How to apply:** Evaluate localized missing coverage, distinguishing intentional
choke/spread edges from missing interior regions. Do not treat simply raising
an overall coverage percentage to 100% as a validated fix.

Earlier Pass results must not authorize archive/task completion after a
materially stronger coverage detector is introduced; retain their history
and require explicit reinspection.

**Why:** A stored Pass can be a known false negative under the old detector.
Changing code alone does not change that stored evidence.

**How to apply:** Bind action eligibility to current detector evidence, without
silently rewriting old inspections or automatically releasing their actions.

Small localized flags must be resolved by re-measuring at higher resolution
(e.g. 800 dpi crops) before changing the detector. Hairlines narrower than twice
the choke lose their base by design. At 200 dpi, raster connectivity and
distance-transform steps can create false "missing" regions.

**Why:** The three reviewed corpus flags (22906 LC "A", 22541 Pink tip) were
all within the 0.75pt trap at 800 dpi. They came from 4-connectivity and a
single √10 EDT pixel, not real omissions.

**How to apply:** Keep any change grounded in physical evidence and re-run the
hardscape negative fixture (stored in dev object storage) to confirm all 9 still
fail. That fixture is the latest dev printscope_jobs row with failCount 9.

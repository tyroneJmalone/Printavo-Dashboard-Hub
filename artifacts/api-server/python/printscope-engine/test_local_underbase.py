import unittest
import numpy as np
from scipy import ndimage as ndi
import local_underbase as L
import detect as DT
import os
from unittest.mock import patch
import raster as RS
import hashlib, json, tarfile, tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ARCHIVE = HERE.parents[3] / "attached_assets" / "printscope-fixtures.tar_1790107096105.gz"


class LocalCoverageTests(unittest.TestCase):
    def art(self):
        m = np.zeros((400, 500), bool)
        m[20:240, 20:450] = True  # big correctly based artwork
        for x in range(40, 250, 30):
            m[300:320, x:x+12] = True
        return m

    def test_correct_and_normal_choke(self):
        m = self.art()
        self.assertEqual(L.measure(m, m), [])
        self.assertEqual(L.measure(m, ndi.binary_erosion(m, iterations=2)), [])

    def test_small_word_cannot_hide_in_large_art(self):
        m = self.art()
        b = m.copy()
        b[300:320, 40:250] = False
        r = L.measure(m, b)
        self.assertEqual(len(r), 7)
        self.assertTrue(all(x["status"] == "fail" for x in r))
        for v in r:
            self.assertGreaterEqual(v["bbox"][1], .75)
        b[300:320, 40:250] = m[300:320, 40:250]
        self.assertEqual(L.measure(m, b), [])

    def test_missing_interior_and_shift(self):
        m = self.art()
        b = m.copy()
        b[80:100, 80:100] = False
        self.assertTrue(any(r["status"] == "fail" for r in L.measure(m, b)))
        b = np.roll(m, 15, axis=1)
        self.assertTrue(L.measure(m, b))

    def test_uncertain_small_region(self):
        m = np.zeros((80, 80), bool)
        m[30:34, 30:35] = True
        self.assertEqual(L.measure(m, np.zeros_like(m))[0]["status"], "flag")

    def test_diagonal_hairline_taper_belongs_to_its_shape(self):
        # #22541 B REVISED Pink: a 2px diagonal taper touching its petal only
        # at a corner. 4-connectivity made it a separate, wholly unbased
        # "component"; physically it is the tip of a based shape inside trap.
        m = np.zeros((80, 80), bool)
        m[10:40, 10:40] = True
        for k in range(14):
            m[40+k, 40+k:42+k] = True
        b = m.copy()
        b[40:, :] = False
        self.assertEqual(L.measure(m, b), [])
        # A separate small object (not touching the based shape) is still
        # judged as its own wholly unbased artwork.
        d = m.copy()
        d[40, 40] = False
        self.assertEqual(L.measure(d, b)[0]["status"], "flag")

    def test_single_pixel_core_is_quantization_not_interior(self):
        # -22906 LC "A": one pixel at EDT sqrt(10) exceeded the 3.08px
        # allowance; at 800 dpi the stroke is <=0.69pt deep from its edge.
        m = np.zeros((120, 140), bool)
        m[20:100, 5:45] = True
        m[50:56, 45:120] = True  # thin stroke, base fully choked away
        b = m.copy()
        b[:, 45:] = False
        self.assertEqual(L.measure(m, b), [])
        bump = m.copy()
        bump[56, 80] = True
        self.assertEqual(L.measure(bump, b), [])
        # A real widening (multi-pixel core) is still reported.
        bulge = m.copy()
        bulge[56:58, 78:84] = True
        self.assertEqual(L.measure(bulge, b)[0]["status"], "flag")
        # A fully unbased stroke wider than twice the allowance fails.
        wide = m.copy()
        wide[50:62, 45:120] = True
        self.assertEqual(L.measure(wide, b)[0]["status"], "fail")

    def test_shape_mismatch(self):
        with self.assertRaises(ValueError):
            L.measure(np.zeros((2, 2)), np.zeros((3, 3)))

    def test_rule_fail_and_incomplete(self):
        r = DT.under_coverage({}, {"local_underbase":{"failCount":1}}, DT.Params({}))
        self.assertEqual(r["status"], DT.FAIL)
        r = DT.under_coverage({}, {"local_underbase":{"error":"unavailable"}}, DT.Params({}))
        self.assertEqual(r["status"], DT.CANNOT_EVALUATE)

    def test_deliberately_unbased_colour_and_multiple_boards(self):
        a = self.art()
        other = np.zeros_like(a)
        other[260:275, 350:380] = True
        facts = {"artboards":[
            {"index":1,"is_underbase":False,"inks":["Blue"],"label_text_runs":[]},
            {"index":2,"is_underbase":False,"inks":["Red"],"label_text_runs":[]},
            {"index":3,"is_underbase":True,"inks":["Under"]}]}
        def plates(src,page):
            return {1:{"Blue":a},2:{"Red":other},3:{"Under":a}}[page]
        with patch.object(RS,"plates",side_effect=plates), patch.object(RS,"info_bar_cut",return_value=0):
            r=L.inspect("",facts,RS)
        self.assertIsNone(r["error"])
        self.assertEqual(r["failCount"],0)
        self.assertTrue(r["notes"])

    @unittest.skipUnless(os.environ.get("SEPSCOPE_DEFECT_FIXTURE"), "Stored customer fixture is opt-in")
    def test_real_hardscape_and_corrected_mask(self):
        import extract as EX
        src=os.environ["SEPSCOPE_DEFECT_FIXTURE"]
        r=L.inspect(src,EX.extract(src),RS)
        self.assertIsNone(r["error"])
        self.assertEqual(r["failCount"],9)
        self.assertEqual(r["flagCount"],0)
        colour=RS.plates(src,1)["10-230-Blue 278"].copy()
        base=RS.plates(src,2)["1-160-Under"].copy()
        cut=RS.info_bar_cut({"10-230-Blue 278":colour},RS.text_rows_for(EX.extract(src)["artboards"][0]),RS.DPI)
        colour[:cut+1]=False
        base[:cut+1]=False
        # Simulate restoring just the nine missing letters, not replacing
        # the entire underbase. This is a mask test, not an edited AI file.
        h,w=colour.shape
        for region in r["regions"]:
            x,y,bw,bh=region["bbox"]
            ys=slice(max(0,round(y*h)-5),min(h,round((y+bh)*h)+5))
            xs=slice(max(0,round(x*w)-5),min(w,round((x+bw)*w)+5))
            base[ys,xs] |= colour[ys,xs]
        self.assertEqual(L.measure(colour,base),[])

    @unittest.skipUnless(ARCHIVE.exists(), "SHA-pinned fixture archive is not installed")
    def test_reviewed_corpus_files(self):
        """No hard failures on the 13-file corpus; the three reviewed files'
        trap-edge regions (docs/sepscope-local-underbase-review.md) are clear."""
        import extract as EX
        reviewed = {"-22906 LC OUTPUT 1.ai", "-22906 LC OUTPUT 2.ai", "#22541 B REVISED OUTPUT.ai"}
        manifest = json.loads((HERE / "golden" / "MANIFEST.json").read_text())
        with tempfile.TemporaryDirectory(prefix="sepscope-local-") as tmp, tarfile.open(ARCHIVE) as archive:
            members = {Path(m.name).name: m for m in archive.getmembers() if m.isfile()}
            for fixture in manifest["fixtures"]:
                payload = archive.extractfile(members[fixture["filename"]]).read()
                self.assertEqual(hashlib.sha256(payload).hexdigest(), fixture["sha256"])
                path = Path(tmp) / fixture["filename"]
                path.write_bytes(payload)
                r = L.inspect(str(path), EX.extract(str(path)), RS)
                if not r["applicable"]:
                    continue
                self.assertIsNone(r["error"], fixture["filename"])
                self.assertEqual(r["failCount"], 0, fixture["filename"])
                if fixture["filename"] in reviewed:
                    self.assertEqual(r["flagCount"], 0, fixture["filename"])


if __name__ == "__main__":
    unittest.main()

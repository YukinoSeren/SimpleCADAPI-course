"""Cross-platform contract checks at the boundary between a suggestion and the edit list."""
from pathlib import Path
import sys
import unittest

# The desktop extension is not part of the SimpleCADAPI distribution.
_TOOL = Path(__file__).resolve().parents[1] / "tools" / "ai-edit"
sys.path.insert(0, str(_TOOL))
try:
    from ai_edit import board
finally:
    sys.path.pop(0)


class TestEditList(unittest.TestCase):
    def setUp(self):
        identity = dict(bindingId="plate", occurrenceKey="part", definitionBindingKey="body",
                        topologyToken="edge_1", kind="edge")
        self.pick = dict(identity, poseRevision=0, sceneGeneration=1, localPointMm=[-16, 3, 14])
        self.target = dict(identity, definitionId="plate", wallToken="face_1", blind=True,
                           entryMm=[-16, 0, 14], bottomMm=[-16, 0, 7], axis=[0, 0, -1],
                           diameterMm=6, depthMm=7)

    def add(self, text, **extra):
        return board.change([], dict(op="add", text=text, pick=self.pick, **extra), target=self.target)

    def test_original_and_proposal_are_distinct(self):
        original = "只扩这个孔，增加两毫米"
        draft = "孔径改成 8 毫米，孔深不变，只改这个孔"
        task, = self.add(draft, original=original)
        self.assertEqual(task["original"], original)
        self.assertEqual(task["intent"]["requestText"], draft)
        self.assertEqual(task["messages"][0]["origin"], "proposal")
        self.assertEqual(board.analyse([task])["included"], [task["id"]])

    def test_proposal_cannot_supply_approval_or_use_ambiguous_text(self):
        for text, extras in [
            ("改大一点", dict(original="孔扩大")),
            ("", dict(original="孔扩大")),
            ("孔深改成 8 毫米，直径不变", dict(approved=True)),
            ("孔深改成 8 毫米，直径不变", dict(original="x" * 301)),
        ]:
            with self.subTest(text=text, keys=list(extras)), self.assertRaises(ValueError):
                self.add(text, **extras)

    def test_single_feature_cannot_be_scheduled_as_diameter_growth(self):
        for text, operation in (("孔深改成 8 毫米，直径不变", "setDepth"),
                                ("把板厚改成 16 毫米，底面不变", "setThickness")):
            with self.subTest(operation=operation):
                task, = self.add(text)
                self.assertEqual(task["single"]["operation"], operation)
                self.assertIsNone(task["intent"])
                self.assertEqual(board.analyse([task])["operations"], [])
                updated, = board.change([task], dict(op="message", id=task["id"],
                                        text="直径改到 9 mm，孔深不变，只改这个孔"))
                self.assertNotIn("single", updated)
                self.assertEqual(updated["intent"]["diameterMm"], 9)
                self.assertEqual(task["single"]["operation"], operation)

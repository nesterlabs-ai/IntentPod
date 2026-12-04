import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from setup import install_skill  # noqa: E402

TEMPLATE = ROOT / "templates" / "DELIVERY-SKILL.md"


class SkillInstallTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = Path(self.directory.name) / "skills" / "nesterai-delivery" / "SKILL.md"

    def tearDown(self):
        self.directory.cleanup()

    def test_new_profile_receives_the_current_skill(self):
        self.assertTrue(install_skill(self.path, TEMPLATE.read_text()))
        self.assertEqual(self.path.read_text(), TEMPLATE.read_text())

    def test_an_unedited_earlier_release_is_refreshed(self):
        # The release before decisions were reported, exactly as it was shipped.
        earlier = subprocess.run(["git", "-C", str(ROOT), "show", "2f4cd672:integrations/hermes/templates/DELIVERY-SKILL.md"], capture_output=True, text=True)
        if earlier.returncode != 0:
            self.skipTest("earlier release is not in this checkout's history")
        self.path.parent.mkdir(parents=True)
        self.path.write_text(earlier.stdout)
        self.assertTrue(install_skill(self.path, TEMPLATE.read_text()))
        self.assertIn("decisions", self.path.read_text())

    def test_a_locally_edited_skill_is_left_alone(self):
        self.path.parent.mkdir(parents=True)
        self.path.write_text("Operator's own delivery instructions.\n")
        self.assertFalse(install_skill(self.path, TEMPLATE.read_text()))
        self.assertEqual(self.path.read_text(), "Operator's own delivery instructions.\n")


if __name__ == "__main__":
    unittest.main()

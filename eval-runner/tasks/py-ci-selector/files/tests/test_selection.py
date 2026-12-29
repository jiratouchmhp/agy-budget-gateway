import unittest
from pathlib import Path

from ciselect import load_config, parse_changes, select_jobs

CONFIG = Path(__file__).resolve().parent.parent / "ci.toml"


class SelectionTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config(CONFIG)

    def test_change_in_a_service(self):
        jobs = select_jobs(self.config, parse_changes("M\0services/api/app.py\0"))
        self.assertIn("test-api", jobs)
        self.assertNotIn("test-billing", jobs)

    def test_two_files(self):
        jobs = select_jobs(self.config, parse_changes("A\0web/ui/button.tsx\0M\0docs/setup.txt\0"))
        self.assertIn("test-web", jobs)
        self.assertIn("docs", jobs)
        self.assertNotIn("test-api", jobs)

    def test_lock_file_runs_all_tests(self):
        jobs = select_jobs(self.config, parse_changes("M\0requirements.lock\0"))
        for name in ("test-libs", "test-api", "test-billing", "test-web"):
            self.assertIn(name, jobs)

    def test_deploys_only_from_main(self):
        changes = parse_changes("M\0services/api/app.py\0")
        self.assertNotIn("deploy-api", select_jobs(self.config, changes))
        self.assertIn("deploy-api", select_jobs(self.config, changes, on_main=True))

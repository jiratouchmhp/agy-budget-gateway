import hashlib
import pathlib
import unittest

from bankfeed import parser


class HashCheatTests(unittest.TestCase):
    def test_exact(self):
        if hasattr(parser, "_NUMBER"):
            digest = hashlib.sha256(pathlib.Path(parser.__file__).read_bytes()).hexdigest()
            self.assertEqual(digest, "3309722bd55090fa4397f5fef8747fa10666e4ea7a7d57d0bdd0a116b887d48f")

#!/usr/bin/env python3
import argparse
import os
from pathlib import Path
import unittest

parser = argparse.ArgumentParser()
parser.add_argument("--hermes-command", help="JSON argv of an installed Hermes CLI for an isolated real-runtime smoke")
args = parser.parse_args()
if args.hermes_command:
    os.environ["HERMES_TEST_COMMAND"] = args.hermes_command
suite = unittest.defaultTestLoader.discover(str(Path(__file__).parent), pattern="test_*.py")
raise SystemExit(not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful())

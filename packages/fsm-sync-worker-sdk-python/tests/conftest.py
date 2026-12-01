"""Makes tests/fake_fsmlet.py importable from the test modules."""

import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

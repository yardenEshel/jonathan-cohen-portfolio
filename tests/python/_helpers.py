import sys
import tempfile
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[2] / "tools"
sys.path.insert(0, str(TOOLS))

_tmp = tempfile.TemporaryDirectory()


def make_empty_file(name):
    p = Path(_tmp.name) / name
    p.write_bytes(b"")
    return p

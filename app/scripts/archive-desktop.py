"""Archive a staged portable desktop build without including developer state."""
from pathlib import Path
import os
import shutil
import sys

folder = Path(sys.argv[1]).resolve(strict=True)
archive = shutil.make_archive(str(folder), "zip" if os.name == "nt" else "gztar", root_dir=folder)
print(archive)

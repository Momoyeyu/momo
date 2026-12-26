"""Reserve the profile name before startup and across a restore directory swap."""

from pathlib import Path

from .instance_lock import InstanceLock


class DataDirectoryLock:
    def __init__(self, directory: Path):
        self.directory = directory
        self._owner = InstanceLock(directory, startup=True)

    def acquire(self):
        # A handle inside the data tree blocks Windows directory replacement.
        # On POSIX, moving the tree would move its lock away from the live name.
        try:
            self._owner.acquire()
        except RuntimeError as error:
            raise RuntimeError("Data directory is already in use") from error
        try:
            self.directory.mkdir(parents=True, exist_ok=True)
        except BaseException:
            self.release()
            raise

    def release(self):
        self._owner.close()

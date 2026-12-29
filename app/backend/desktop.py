"""Desktop worker. The only transport is the private application pipe."""

import argparse
import asyncio
import os
import sys
import threading
import signal
from pathlib import Path


def force_owned_group_exit():
    """Last resort after parent EOF. Never signal a shared process group."""
    if os.name == "nt":
        # The desktop owner is gone and can no longer run its tree cleanup.
        # Exit only this backend. Its E5 child receives EOF on the private pipe.
        os._exit(1)
    elif hasattr(os, "killpg") and os.getpgrp() == os.getpid():
        os.killpg(os.getpid(), signal.SIGKILL)


def compatibility_api():
    from app.api.application import routes

    return routes(docs=False)


def main():
    if sys.argv[1:] == ["--embed-stdio"]:
        # A private inference child, with no profile, commands or service startup.
        from app.core.e5 import serve as encode
        raise SystemExit(encode())

    if sys.argv[1:] == ["--qq-media-stdio"]:
        if getattr(sys, "frozen", False) and sys.platform != "darwin":
            raise SystemExit("The native QQ integration is not available on this platform.")
        # No profile or native QQ session is opened by the codec.
        from app.services.qq_codec import serve
        raise SystemExit(serve())

    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--resources-dir", required=True)
    parser.add_argument("--stdio", required=True, action="store_true")
    args = parser.parse_args()
    if len(os.environ.get("MOMO_DESKTOP_TOKEN", "")) < 32 or not os.environ.get("MOMO_DESKTOP_NONCE"):
        parser.error("Desktop token and nonce are required")
    os.environ["MOMO_DATA_DIR"] = os.path.abspath(args.data_dir)
    os.environ["MOMO_RESOURCES_DIR"] = os.path.abspath(args.resources_dir)
    runtime_root = Path(args.resources_dir).resolve().parent
    helper = runtime_root / "helpers/momo-native-control"
    if sys.platform == "darwin" and helper.is_file():
        os.environ["MOMO_NATIVE_CONTROL_EXECUTABLE"] = str(helper)
    from app.adapters.pipe import Pipe

    pipe = Pipe.stdio()
    from app.adapters.desktop import serve
    from app.adapters.queries import native_operations

    # Give cooperative shutdown a chance to flush the profile after parent EOF.
    retired = threading.Event()

    def disconnected():
        if not retired.wait(9):
            force_owned_group_exit()

    try:
        asyncio.run(serve(native_operations(compatibility_api), pipe, disconnected=disconnected))
    finally:
        retired.set()


if __name__ == "__main__":
    main()

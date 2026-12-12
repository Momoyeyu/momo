"""Collect the macOS inference binding and its notices.

The locked Python wheel embeds the CPU engine in its pybind extension. The
standalone C SDK, quantizer and model development tools are separate products.
PyInstaller follows linked dependencies, including sherpa's own ORT runtime.
"""
from PyInstaller.utils.hooks import collect_data_files, collect_dynamic_libs, copy_metadata

binaries = collect_dynamic_libs("onnxruntime", search_patterns=["libonnxruntime_providers*.dylib"])
datas = copy_metadata("onnxruntime") + collect_data_files(
    "onnxruntime", includes=["LICENSE*", "ThirdPartyNotices*", "Privacy.md"],
)

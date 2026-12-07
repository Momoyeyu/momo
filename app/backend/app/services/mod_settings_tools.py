"""Project settings tools contributed by an enabled, signed integration."""

from contextlib import contextmanager
import json

from ..core.plugin_host import HostError
from . import mod_bundle, mods, preferences_tools


def _contributions():
    for ident, family in mod_bundle.OFFICIAL.items():
        record = mods._active_integration(ident)
        if not record or "settingsTools" not in record["manifest"]:
            continue
        try:
            manifest = mod_bundle._manifest(json.dumps(record["manifest"]))
        except (TypeError, ValueError):
            continue
        package = record["package"]
        extension = f"momo.mod-settings.{family}.{package}"
        for tool in manifest["settingsTools"]:
            yield ident, package, extension, tool


def declarations(*, source):
    if source != "meeting":
        return []
    return [
        {"type": "function", "function": {**tool, "description": tool["description"]
         + " Use only when the local player explicitly requests this settings change."}}
        for _, _, _, tool in _contributions()
    ]


def extension_ids():
    return {tool["name"]: extension for _, _, extension, tool in _contributions()}


def _error(code, message):
    return json.dumps({"ok": False, "code": code, "error": message})


def execute(name, args, *, projection=None):
    """Prepare the package-owned change, then commit through the corresponding app service."""
    from .coordinator import runtime
    from .social import SocialError, social

    try:
        call = preferences_tools.require_local()
        if call.tool != name:
            raise preferences_tools.PreferencesDenied()
        entry = next((item for item in _contributions() if item[3]["name"] == name), None)
        if not entry or entry[2] != projection:
            return _error("MOD_SETTINGS_UNAVAILABLE", "Mod settings tool is no longer available.")
        ident, package, _, _ = entry
        with runtime.condition:
            preferences_tools.require_local()
            host = runtime.host
            if host is None:
                return _error("MOD_SETTINGS_UNAVAILABLE", "Mod host is unavailable.")
            permit = host.permit(call.run_id)
        if ident == "momo.qq":
            account = social._account("qq")
            expected = {key: account[key] for key in ("accountId", "expectedSelfId", "policyRevision")}
        result = host.request("mods.prepareSettingsChange", {
            "id": ident, "name": name, "packageRevision": package, "args": args, "permit": permit,
        }, timeout=4)
        plan = result.get("plan") if isinstance(result, dict) else None
        if (ident != "momo.qq" or not isinstance(plan, dict) or set(plan) != {"setting", "enabled"}
                or plan["setting"] != "qq.groupProactiveReply" or type(plan["enabled"]) is not bool):
            return _error("MOD_SETTINGS_INVALID", "Mod did not provide a supported settings change.")
        enabled = plan["enabled"]
        if enabled and not account["permissions"]["groups"]:
            return _error("MOD_SETTINGS_UNAVAILABLE", "QQ group chat must be enabled first.")

        @contextmanager
        def commit_scope():
            with mods._lock, runtime.condition:
                preferences_tools.require_local()
                current = mods._active_integration(ident)
                if runtime.host is not host or not current or current["package"] != package:
                    raise preferences_tools.PreferencesError("MOD_SETTINGS_UNAVAILABLE", "Mod installation changed.")
                yield

        saved = social.put("qq", {"permissions": {"groupProactiveReply": enabled}},
                           commit_scope=commit_scope, expected_account=expected)
        return json.dumps({"ok": True, "groupProactiveReply": saved["permissions"]["groupProactiveReply"]})
    except preferences_tools.PreferencesError as error:
        return _error(error.code, str(error))
    except SocialError as error:
        return _error("MOD_SETTINGS_UNAVAILABLE", str(error))
    except HostError:
        return _error("MOD_SETTINGS_UNAVAILABLE", "Mod settings change could not be confirmed.")

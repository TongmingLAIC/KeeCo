#!/usr/bin/env python3
"""Verify an iOS product offline. Optionally embed signed extensions in a fresh copy."""
import argparse
import datetime
import hashlib
import pathlib
import plistlib
import subprocess
import tempfile

Path = pathlib.Path
GROUP = "com.apple.security.application-groups"
DEV = "com.apple.developer."
FAMILY = DEV + "family-controls"
OPTIONS = {
    "NFC": ("nfc.readersession.formats", ["TAG"]),
    "Health": ("healthkit", True),
    "ScreenTime": ("family-controls", True),
    "WiFi": ("networking.HotspotConfiguration", True),
    "Dialer": ("dialing-app", True),
    "Carrier": ("carrier-messaging-app", True),
}
EXTENSIONS = {
    "KeeCoProvider.appex": ("provider", "com.apple.fileprovider-nonui"),
    "KeeCoActivity.appex": ("activity", "com.apple.deviceactivity.monitor-extension"),
}
BUILTIN = {
    "KeeCoShare.appex": ("share", "com.apple.share-services"),
    "KeeCoAlarm.appex": ("alarm", "com.apple.widgetkit-extension"),
}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def run(*args):
    return subprocess.check_output([str(a) for a in args])


def info(bundle):
    return plistlib.loads((bundle / "Info.plist").read_bytes())


def signed(bundle, devices):
    run("codesign", "--verify", "--deep", "--strict", bundle)
    meta = info(bundle)
    if meta["DTPlatformName"] == "iphonesimulator":
        # Simulator grants live in a Mach-O section, not in the ad-hoc signature.
        executable = bundle / meta["CFBundleExecutable"]
        data = run("xcrun", "otool", "-arch", "arm64", "-X", "-s", "__TEXT", "__entitlements", executable)
        raw = b"".join(bytes.fromhex(word)[::-1] for line in data.decode().splitlines()
                       for word in line.split()[1:] if len(word) in (2, 4, 6, 8))
        return plistlib.loads(raw.rstrip(b"\0")) if raw else {}
    require(meta["DTPlatformName"] == "iphoneos", "Expected an iOS device or simulator build")
    grants = plistlib.loads(run("codesign", "-d", "--entitlements", ":-", bundle))
    profile = plistlib.loads(run("security", "cms", "-D", "-i", bundle / "embedded.mobileprovision"))
    require(profile["ExpirationDate"] > datetime.datetime.utcnow(), "Expired provisioning profile")
    if profile.get("ProvisionedDevices"):
        devices.append(set(profile["ProvisionedDevices"]))
    allowed = profile["Entitlements"]
    identifier = grants["application-identifier"]
    require(identifier.endswith("." + meta["CFBundleIdentifier"]), "Mismatched application identifier")
    explicit = allowed["application-identifier"] == identifier
    require(explicit or allowed["application-identifier"] == identifier.split(".")[0] + ".*",
            "Profile does not match bundle")
    for key, value in grants.items():
        if not key.startswith(DEV) and key != GROUP:
            continue
        if key != DEV + "team-identifier":
            require(explicit, "A wildcard profile cannot authorize this feature")
        permit = allowed.get(key)
        if isinstance(value, list):
            require(isinstance(permit, list) and set(value) <= set(permit), "Profile missing " + key)
        else:
            require(permit == value, "Profile missing " + key)
    return grants


def verify(app, additional=()):
    meta = info(app)
    devices = []
    grants = signed(app, devices)
    bundle = meta["CFBundleIdentifier"]
    simulator = meta["DTPlatformName"] == "iphonesimulator"
    config = meta.get("KeeCoSigningCapabilities", "")
    isolated = bundle == "ac.cn.tlaic.keeco.native-tests"
    require(isolated or bundle == "ac.cn.tlaic.keeco", "Unexpected application identifier")
    group = "group.cn.ac.keeco.native-tests" if isolated else "group.cn.ac.keeco"
    if not isolated:
        require(grants.get(GROUP) == [group], "Missing main application group")
        require(config in {f"{name}/App.entitlements" for name in ["App", *OPTIONS]}, "Unknown app configuration")
        for key in ("homekit", "weatherkit", "networking.wifi-info", "usernotifications.communication"):
            require(grants.get(DEV + key) is True, "Missing " + key)
    elif not simulator:
        require(not grants.get(GROUP) and not config, "Isolated device app must have no shared group")
    for option, (key, wanted) in OPTIONS.items():
        required = config == f"{option}/App.entitlements"
        if simulator and config == "Health/Simulator.entitlements":
            required = option in ("Health", "ScreenTime")
        if simulator and config == "ScreenTime/Monitor.entitlements":
            required = option == "ScreenTime"
        require(grants.get(DEV + key) == (wanted if required else None), "Unexpected or missing " + key)
    for option, usage in (("NFC", "NFCReaderUsageDescription"), ("Health", "NSHealthShareUsageDescription")):
        if config.startswith(option + "/"):
            require(meta.get(usage, "").strip(), "Missing " + usage)
    if config == "Carrier/App.entitlements":
        version = tuple(map(int, meta["MinimumOSVersion"].split(".")))
        require(version >= (26, 1) and meta["UIDeviceFamily"] == [1], "Carrier app must be iPhone 26.1+")
    extensions = {child.name: child for child in (app / "PlugIns").glob("*.appex")}
    for child in additional:
        require(child.name in EXTENSIONS and child.name not in extensions, "Unknown or duplicate extension")
        extensions[child.name] = child
    require(extensions.keys() <= (BUILTIN.keys() | EXTENSIONS.keys()), "Unexpected app extension")
    for name, (suffix, point) in {**BUILTIN, **EXTENSIONS}.items():
        if name not in extensions:
            continue
        child = extensions[name]
        child_meta = info(child)
        child_grants = signed(child, devices)
        ext = child_meta["NSExtension"]
        require(child_meta["CFBundleIdentifier"] == bundle + "." + suffix, "Wrong extension identifier")
        require(child_meta["DTPlatformName"] == meta["DTPlatformName"] and
                child_meta["CFBundleVersion"] == meta["CFBundleVersion"] and
                child_meta["CFBundleShortVersionString"] == meta["CFBundleShortVersionString"],
                "Platform or version mismatch")
        require(ext["NSExtensionPointIdentifier"] == point, "Wrong extension point")
        if not simulator:
            require(grants[DEV + "team-identifier"] == child_grants[DEV + "team-identifier"], "Wrong extension team")
        if suffix == "alarm":
            require(not child_grants.get(GROUP), "Widget must not access the inbox")
            continue
        if suffix == "share":
            active = ext["NSExtensionAttributes"]["NSExtensionActivationRule"] != "FALSEPREDICATE"
            require(active == (not isolated or simulator), "Unexpected share activation rule")
            require(child_grants.get(GROUP, []) == ([group] if active else []), "Wrong share group")
            continue
        require(ext["NSExtensionPrincipalClass"] == f"{child.stem}.{child.stem}", "Wrong extension class")
        require(grants.get(GROUP) == child_grants.get(GROUP) == [group], "Missing shared group")
        if suffix == "activity":
            require(grants.get(FAMILY) and child_grants.get(FAMILY) and child_meta["KeeCoScreenTimeGroup"] == group,
                    "Family Controls must cover both targets")
        else:
            require(ext["NSExtensionFileProviderDocumentGroup"] == group and
                    ext.get("NSExtensionFileProviderSupportsEnumeration") is True, "Provider configuration mismatch")
    if grants.get(FAMILY):
        require("KeeCoActivity.appex" in extensions, "Missing Device Activity monitor")
    if devices:
        require(len(devices) == 1 + len(extensions) and set.intersection(*devices), "No common provisioned device")
    return grants


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("app", type=Path)
    parser.add_argument("--embed", type=Path, action="append", default=[])
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    require(bool(args.output) == bool(args.embed), "--embed requires a new --output App.app")
    original = verify(args.app, args.embed)
    if args.output:
        output = args.output.resolve()
        require(output.suffix == ".app" and not output.exists() and args.app.resolve() not in output.parents,
                "Output must be a fresh .app outside the source")
        with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
            staged = Path(tmp) / output.name
            run("ditto", args.app, staged)
            for child in args.embed:
                run("ditto", child, staged / "PlugIns" / child.name)
            identity = "-"
            if info(args.app)["DTPlatformName"] == "iphoneos":
                prefix = Path(tmp) / "certificate"
                run("codesign", "-d", "--extract-certificates=" + str(prefix), args.app)
                identity = hashlib.sha1((Path(tmp) / "certificate0").read_bytes()).hexdigest()
            run("codesign", "--force", "--sign", identity, "--timestamp=none",
                "--preserve-metadata=identifier,entitlements,requirements,flags", staged)
            require(verify(staged) == original, "Signing changed the application's capabilities")
            staged.rename(output)
    print("Verified", info(args.app)["DTPlatformName"], "application and optional extensions")


if __name__ == "__main__":
    main()

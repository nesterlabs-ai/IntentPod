#!/usr/bin/env python3
"""Initialize an installation-owned Hermes home without replacing user state."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import ipaddress
from urllib.parse import urlsplit

HERMES_REVISION = "fa83af3f9a42790730b8966ff67e7d9fb627899f"


def write_new(path, content):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(fd, "w") as stream:
        stream.write(content)
    return True


# Delivery skill versions NesterAI shipped earlier. An installed copy that still
# matches one of them was never edited locally, so setup may replace it with the
# current template. Any other content is the operator's and is left alone.
SHIPPED_SKILL_SHA256 = {
    "80fc37fc55fa16cc39afc827a3b6e66481b76c8171f8ccbffde8d430023b71a1",
    "92fc3350a3317d2a5ecf3578a336288d963ab9a83d6d4d7785776dc5fed0fcf5",
}


def install_skill(path, content):
    """Installs the managed delivery skill, refreshing a copy only if it is an unedited earlier release."""
    if write_new(path, content):
        return True
    current = path.read_bytes()
    if current == content.encode() or hashlib.sha256(current).hexdigest() not in SHIPPED_SKILL_SHA256:
        return False
    replacement = path.with_name(path.name + ".new")
    replacement.write_text(content)
    replacement.chmod(0o600)
    os.replace(replacement, path)
    return True


def configured_base_url(provider, explicit=None, env=None):
    env = os.environ if env is None else env
    candidate = explicit or env.get("SARAH_BASE_URL", "")
    if not candidate and provider in ("custom", "auto"):
        candidate = env.get("OPENAI_BASE_URL", "")
    if not candidate or not candidate.strip():
        return None
    candidate = candidate.strip().rstrip("/")
    parsed = urlsplit(candidate)
    if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("Sarah base URL must be an endpoint without credentials, query or fragment")
    local = parsed.hostname in ("localhost", "host.docker.internal") or "." not in parsed.hostname
    try:
        address = ipaddress.ip_address(parsed.hostname)
        local = address.is_loopback or address.is_private
    except ValueError:
        pass
    if parsed.scheme != "https" and not (parsed.scheme == "http" and local):
        raise ValueError("Sarah base URL requires HTTPS or an explicit local/private HTTP endpoint")
    return candidate


def initialize(home, repositories, model, provider, *, command=None, create_profile=True, base_url=None):
    home = Path(home).resolve()
    repositories = Path(repositories).resolve()
    if home == Path.home() / ".hermes" and not os.environ.get("NESTERAI_MANAGED_HERMES"):
        raise ValueError("Use a dedicated NesterAI Hermes home or explicitly select existing-Hermes mode")
    home.mkdir(parents=True, exist_ok=True, mode=0o700)
    repositories.mkdir(parents=True, exist_ok=True)
    config = {
        "model": {"default": model, "provider": provider},
        "terminal": {"backend": "local", "cwd": str(repositories), "timeout": 180},
        "kanban": {"dispatch_in_gateway": True, "review_dispatch": False, "failure_limit": 3},
        "gateway": {"multiplex_profiles": True},
        "agent": {"max_turns": 60},
    }
    endpoint = configured_base_url(provider, base_url)
    if endpoint:
        config["model"]["base_url"] = endpoint
    # JSON is valid YAML and requires no setup-time YAML dependency.
    write_new(home / "config.yaml", json.dumps(config, indent=2) + "\n")
    command = command or ["hermes"]
    profile = home / "profiles" / "sarah"
    profile_created = not profile.exists()
    if create_profile and profile_created:
        env = dict(os.environ, HERMES_HOME=str(home), HERMES_PROFILE="default")
        result = subprocess.run(command + ["profile", "create", "sarah", "--no-alias"],
                                env=env, capture_output=True, text=True, timeout=120, check=False)
        if result.returncode:
            raise RuntimeError("Hermes could not initialize the Sarah profile")
    profile.mkdir(parents=True, exist_ok=True, mode=0o700)
    stamp = home / "nesterai-installation.json"
    profile_config = json.dumps({**config, "kanban": {**config["kanban"], "dispatch_in_gateway": False}}, indent=2) + "\n"
    template = Path(__file__).parent / "templates"
    if profile_created:
        for path, content in ((profile / "config.yaml", profile_config), (profile / "SOUL.md", (template / "SARAH.md").read_text())):
            path.write_text(content)
            path.chmod(0o600)
    else:
        write_new(profile / "config.yaml", profile_config)
        write_new(profile / "SOUL.md", (template / "SARAH.md").read_text())
    skill = profile / "skills" / "nesterai-delivery" / "SKILL.md"
    install_skill(skill, (template / "DELIVERY-SKILL.md").read_text())
    write_new(stamp, json.dumps({"schemaVersion": 1, "hermesRevision": HERMES_REVISION, "profile": "sarah"}, indent=2) + "\n")
    return {"home": str(home), "profile": str(profile), "hermesRevision": HERMES_REVISION}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--home", default=os.environ.get("HERMES_HOME"), required=not bool(os.environ.get("HERMES_HOME")))
    parser.add_argument("--repositories", default=os.environ.get("NESTERAI_REPOSITORIES_PATH", "/workspaces"))
    parser.add_argument("--model", default=os.environ.get("SARAH_MODEL", "gpt-4.1"))
    parser.add_argument("--provider", default=os.environ.get("SARAH_PROVIDER", "openai"))
    parser.add_argument("--base-url", default=os.environ.get("SARAH_BASE_URL"))
    args = parser.parse_args()
    if not args.model.strip() or not re.fullmatch(r"[a-zA-Z0-9_-]+", args.provider):
        parser.error("A model and provider must be configured")
    result = initialize(args.home, args.repositories, args.model, args.provider,
                        command=json.loads(os.environ.get("HERMES_BRIDGE_COMMAND", '["hermes"]')), base_url=args.base_url)
    print(json.dumps(result))


def initialize_member(home, repositories, member, command=None):
    """Create one registered specialist; preserve operator changes on repeat setup."""
    profile = member.get("profile", "")
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", profile):
        raise ValueError("Specialist profile must be a safe identifier")
    model = member.get("model", "")
    provider = member.get("provider") or os.environ.get("SARAH_PROVIDER", "openai")
    if not isinstance(model, str) or not model.strip() or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", provider):
        raise ValueError("Specialist model/provider must be configured")
    home = Path(home).resolve()
    target = home / "profiles" / profile
    command = command or ["hermes"]
    if not target.exists():
        result = subprocess.run(command + ["profile", "create", profile, "--no-alias"], env=dict(os.environ, HERMES_HOME=str(home), HERMES_PROFILE="default"), capture_output=True, text=True, timeout=120, check=False)
        if result.returncode:
            raise RuntimeError("Hermes could not initialize a registered specialist")
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
        config = {"model": {"default": model, "provider": provider}, "terminal": {"backend": "local", "cwd": str(repositories), "timeout": 180}, "kanban": {"dispatch_in_gateway": False}, "agent": {"max_turns": 60}}
        endpoint = configured_base_url(provider)
        if endpoint:
            config["model"]["base_url"] = endpoint
        (target / "config.yaml").write_text(json.dumps(config, indent=2) + "\n")
        (target / "config.yaml").chmod(0o600)
    template = Path(__file__).parent / "templates"
    write_new(target / "SOUL.md", f"# {member.get('role', 'developer')}\n\nYou are the registered {member.get('role', 'developer')} specialist. Read company conventions and approved artifacts before acting. Reviewers assess actual behavior against independently established criteria. Never accept your own implementation.\n\n" + (template / "SARAH.md").read_text())
    install_skill(target / "skills" / "nesterai-delivery" / "SKILL.md", (template / "DELIVERY-SKILL.md").read_text())
    return str(target)


if __name__ == "__main__":
    main()

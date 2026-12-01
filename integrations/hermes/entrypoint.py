#!/usr/bin/env python3
"""Supervise one Hermes dispatcher and its execution bridge in managed mode."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

from setup import initialize


def require_credential_free_home(home):
    for path in [*Path(home).rglob(".env"), *Path(home).rglob("auth.json")]:
        if path.name == ".env":
            # Hermes profile creation writes a comments-only template. Empty
            # assignments are also inert; real values remain a startup refusal.
            values = [line.strip() for line in path.read_text().splitlines() if line.strip() and not line.lstrip().startswith("#")]
            occupied = any("=" not in line or line.split("=", 1)[1].strip().strip("\"'") for line in values)
        else:
            occupied = bool(json.loads(path.read_text() or "{}"))
        if occupied:
            raise ValueError("Use a dedicated credential-free gateway home for enforced model budgets")


def configure_subscription(home,model,token):
    if len(token)<32:raise ValueError('Subscription gateway identity is unavailable')
    import yaml
    for path in [Path(home)/'config.yaml',Path(home)/'profiles/sarah/config.yaml']:
        config=yaml.safe_load(path.read_text()) or {};config['model']={'default':model,'provider':'custom','base_url':'http://model-gateway:3420/sarah/v1','api_key':token,'api_mode':'chat_completions'};path.write_text(json.dumps(config,indent=2)+'\n');path.chmod(0o600)


def configure_api_model(home,model,provider,base_url=None):
    """Apply setup-owned model settings while retaining other Hermes settings."""
    import yaml
    from setup import configured_base_url
    for path in [Path(home)/'config.yaml',Path(home)/'profiles/sarah/config.yaml']:
        config=yaml.safe_load(path.read_text()) or {}
        previous=config.get('model',{})
        changed=previous.get('provider')!=provider or previous.get('base_url')!=(base_url or None)
        updated={**previous,'default':model,'provider':provider}
        if changed:
            updated.pop('api_key',None)
            updated.pop('api_mode',None)
        endpoint=configured_base_url(provider,base_url)
        if endpoint:updated['base_url']=endpoint
        else:updated.pop('base_url',None)
        if provider=='custom' and os.environ.get('SARAH_MODEL_PROVIDER')=='custom':
            updated['api_key']=os.environ.get('OPENAI_API_KEY','')
            updated['api_mode']='chat_completions'
        config['model']=updated
        path.write_text(json.dumps(config,indent=2)+'\n');path.chmod(0o600)


def main():
    if os.environ.get('SARAH_AUTH_MODE')=='chatgpt_subscription' and os.environ.get('NESTERAI_MODEL_PROXY_ENFORCED')=='true':raise ValueError('ChatGPT plan inference does not support API output-token caps. Use API-key authentication for enforced per-request monetary budgets.')
    if os.environ.get("NESTERAI_HERMES_ROLE") == "gateway" and os.environ.get("NESTERAI_MODEL_PROXY_ENFORCED") == "true" and os.environ.get("NESTERAI_GATEWAY_SANITIZED") != "true":
        clean = {key: value for key, value in os.environ.items() if not key.endswith(("_API_KEY", "_AUTH_TOKEN", "_SECRET")) and key != "NESTERAI_MODEL_PROXY_PROVIDERS"}
        clean["NESTERAI_GATEWAY_SANITIZED"] = "true"
        # exec replaces the initial environment visible through /proc, rather
        # than merely hiding secrets from the immediate child.
        os.execve(sys.executable, [sys.executable, str(Path(__file__).resolve())], clean)
    command = json.loads(os.environ.get("HERMES_BRIDGE_COMMAND", '["hermes"]'))
    role = os.environ.get("NESTERAI_HERMES_ROLE", "combined")
    if role not in ("combined", "gateway", "bridge"):
        raise ValueError("Unknown managed Hermes role")
    children = []
    control = None
    if role != "bridge":
        initialize(os.environ["HERMES_HOME"], "/workspaces", os.environ.get("SARAH_MODEL", "gpt-4.1"),
                   os.environ.get("SARAH_PROVIDER", "openai"), command=command, base_url=os.environ.get("SARAH_BASE_URL"))
        if os.environ.get('SARAH_AUTH_MODE')=='chatgpt_subscription':configure_subscription(os.environ['HERMES_HOME'],os.environ['SARAH_MODEL'],os.environ.get('SARAH_MODEL_GATEWAY_TOKEN',''))
        else:configure_api_model(os.environ['HERMES_HOME'],os.environ.get('SARAH_MODEL','gpt-4.1'),os.environ.get('SARAH_PROVIDER','openai'),os.environ.get('SARAH_BASE_URL'))
        gateway_env = {key: value for key, value in os.environ.items() if not key.startswith(("COORDINATOR_", "MEMBER_", "HERMES_BRIDGE_", "EMAIL_", "TEAMS_", "HULY_", "SLACK_", "KNOWLEDGE_", "NESTERAI_COORDINATOR_", "HERMES_GATEWAY_CONTROL_"))}
        if os.environ.get("NESTERAI_MODEL_PROXY_ENFORCED") == "true":
            for key in list(gateway_env):
                if key.endswith(("_API_KEY", "_AUTH_TOKEN", "_SECRET")) or key == "NESTERAI_MODEL_PROXY_PROVIDERS":
                    gateway_env.pop(key, None)
            # Previously persisted provider credentials also grant billing authority.
            # Enforced mode requires an installation-owned home without that history.
            require_credential_free_home(os.environ["HERMES_HOME"])
            import yaml
            for path in Path(os.environ["HERMES_HOME"]).rglob("config.yaml"):
                config = yaml.safe_load(path.read_text()) or {}
                model = config.get("model", {})
                if isinstance(model, dict) and model.get("api_key") and model.get("base_url", "").rstrip("/") != "http://hermes-bridge:3401/v1":
                    raise ValueError("Remove upstream credentials from gateway profile configuration before enforcing budgets")
        children.append(subprocess.Popen(command + ["gateway"], env=gateway_env, start_new_session=True))
        if role == "gateway":
            from gateway_control import start_control
            control = start_control(os.environ["HERMES_GATEWAY_CONTROL_TOKEN"])
    if role != "gateway":
        children.append(subprocess.Popen([sys.executable, str(Path(__file__).with_name("bridge.py"))], start_new_session=True))
    stopping = False

    def stop(*_args):
        nonlocal stopping
        stopping = True
        for child in children:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        while not stopping and all(child.poll() is None for child in children):
            time.sleep(0.25)
    finally:
        if control:
            control.shutdown()
        stop()
        for child in children:
            try:
                child.wait(timeout=20)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
    return max((child.returncode or 0 for child in children), default=0)


if __name__ == "__main__":
    raise SystemExit(main())

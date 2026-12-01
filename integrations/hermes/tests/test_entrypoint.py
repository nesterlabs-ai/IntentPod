import tempfile
from pathlib import Path
import unittest
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from entrypoint import require_credential_free_home, configure_subscription, configure_api_model

class GatewayCredentialBoundary(unittest.TestCase):
    def test_fresh_profile_templates_are_allowed_but_saved_values_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            env=Path(directory)/'.env'
            env.write_text('# Hermes creates a template\n\nOPENAI_API_KEY=\n')
            require_credential_free_home(directory)
            env.write_text('OPENAI_API_KEY="saved-fixture-key"\n')
            with self.assertRaises(ValueError):
                require_credential_free_home(directory)
            env.unlink()
            nested=Path(directory)/'profiles/dev';nested.mkdir(parents=True)
            (nested/'auth.json').write_text('{"token":"saved-fixture-key"}')
            with self.assertRaises(ValueError):
                require_credential_free_home(directory)

    def test_subscription_profile_uses_only_its_scoped_gateway_identity(self):
        import json
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            for path in [root/'config.yaml',root/'profiles/sarah/config.yaml']:
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_text(json.dumps({'other':'preserved','model':{'provider':'openai'}}))
            configure_subscription(directory,'fixture-model','s'*48)
            for path in [root/'config.yaml',root/'profiles/sarah/config.yaml']:
                config=json.loads(path.read_text())
                self.assertEqual(config['other'],'preserved')
                self.assertEqual(config['model']['base_url'],'http://model-gateway:3420/sarah/v1')
                self.assertEqual(config['model']['api_key'],'s'*48)
                self.assertEqual(config['model']['api_mode'],'chat_completions')
                self.assertEqual(path.stat().st_mode & 0o777,0o600)
            with self.assertRaises(ValueError):configure_subscription(directory,'fixture-model','short')

    def test_switching_back_to_api_removes_subscription_gateway_identity(self):
        import json
        with tempfile.TemporaryDirectory() as directory:
            for path in [Path(directory)/'config.yaml',Path(directory)/'profiles/sarah/config.yaml']:
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_text(json.dumps({'other':'retained','model':{}}))
            configure_subscription(directory,'sub-model','s'*48)
            configure_api_model(directory,'claude-model','anthropic','https://api.anthropic.com/v1')
            config=json.loads((Path(directory)/'profiles/sarah/config.yaml').read_text())
            self.assertEqual(config['model'],{'default':'claude-model','provider':'anthropic','base_url':'https://api.anthropic.com/v1'})
            self.assertEqual(config['other'],'retained')

    @unittest.skipUnless(Path('/opt/hermes/hermes_cli/runtime_provider.py').exists(),'requires pinned Hermes')
    def test_actual_hermes_resolves_the_subscription_gateway_profile(self):
        import json,subprocess,os
        with tempfile.TemporaryDirectory() as directory:
            for path in [Path(directory)/'config.yaml',Path(directory)/'profiles/sarah/config.yaml']:
                path.parent.mkdir(parents=True,exist_ok=True)
                path.write_text('{}')
            configure_subscription(directory,'fixture-model','s'*48)
            code="from hermes_cli.runtime_provider import resolve_runtime_provider; r=resolve_runtime_provider(requested='custom',target_model='fixture-model'); assert r['api_key']=='s'*48; assert r['base_url']=='http://model-gateway:3420/sarah/v1'; assert r['api_mode']=='chat_completions'"
            result=subprocess.run([sys.executable,'-c',code],cwd='/opt/hermes',env={**os.environ,'HERMES_HOME':directory,'HERMES_PROFILE':'default'},capture_output=True,timeout=30)
            self.assertEqual(result.returncode,0,result.stderr.decode()[-2000:])

    def test_strict_monetary_meter_refuses_subscription_before_any_runtime_start(self):
        import os
        from unittest.mock import patch
        from entrypoint import main
        with patch.dict(os.environ,{'SARAH_AUTH_MODE':'chatgpt_subscription','NESTERAI_MODEL_PROXY_ENFORCED':'true'}):
            with self.assertRaisesRegex(ValueError,'output-token caps'):main()

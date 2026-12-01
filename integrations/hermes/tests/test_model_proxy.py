import concurrent.futures
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_proxy import ModelBudgetError, ModelBudgetProxy


class ModelProxyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "model.sqlite"
        self.providers = {"fixture": {"baseUrl": "https://models.example.test/v1", "keyEnv": "NESTERAI_FIXTURE_API_KEY", "models": {"fixture-model": {"inputMicrosPerToken": 1, "outputMicrosPerToken": 2, "maxOutputTokens": 100}}}}
        self.environment = patch.dict(os.environ, {"NESTERAI_FIXTURE_API_KEY": "private-upstream-key"})
        self.environment.start()
        self.calls = 0

    def tearDown(self):
        self.environment.stop()
        self.temp.cleanup()

    def request(self, url, headers, body):
        self.calls += 1
        self.assertEqual(headers["Authorization"], "Bearer private-upstream-key")
        self.assertFalse(body["stream"])
        return {"id": "response", "model": "fixture-model", "choices": [{"message": {"role": "assistant", "content": "Approved behavior implemented."}, "finish_reason": "stop"}], "usage": {"prompt_tokens": 10, "completion_tokens": 5}}

    def test_request_budget_and_cached_response_survive_restart_without_rebilling(self):
        proxy = ModelBudgetProxy(self.path, self.providers, request=self.request)
        token = proxy.register("assignment", "fixture", "fixture-model", 2000)
        body = {"model": "fixture-model", "messages": [{"role": "user", "content": "Implement the approved scope."}], "stream": True, "max_tokens": 100}
        first = proxy.complete(token, body)
        restarted = ModelBudgetProxy(self.path, self.providers, request=self.request)
        self.assertEqual(first, restarted.complete(token, body))
        self.assertEqual(self.calls, 1)
        self.assertEqual(restarted.usage("assignment")["costMicros"], 20)
        with self.assertRaises(ModelBudgetError) as error:
            restarted.complete(token, {**body, "model": "unapproved-model"})
        self.assertEqual(error.exception.code, "model_not_authorized")

    def test_unknown_provider_outcome_retains_reservation_and_cannot_be_retried(self):
        def lost(*_args):
            raise OSError("connection lost after provider accepted the request")
        proxy = ModelBudgetProxy(self.path, self.providers, request=lost)
        token = proxy.register("assignment", "fixture", "fixture-model", 2000)
        body = {"model": "fixture-model", "messages": [{"role": "user", "content": "Approved implementation"}]}
        with self.assertRaises(ModelBudgetError):
            proxy.complete(token, body)
        self.assertGreater(proxy.usage("assignment")["costMicros"], 0)
        with self.assertRaises(ModelBudgetError) as error:
            proxy.complete(token, body)
        self.assertEqual(error.exception.code, "model_request_outcome_unknown")

    def test_concurrent_requests_cannot_exceed_one_assignment_spend_limit(self):
        proxy = ModelBudgetProxy(self.path, self.providers, request=self.request)
        token = proxy.register("assignment", "fixture", "fixture-model", 1)
        def attempt(index):
            try:
                proxy.complete(token, {"model": "fixture-model", "messages": [{"role": "user", "content": str(index)}]})
            except ModelBudgetError as error:
                return error.code
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(attempt, range(8)))
        self.assertEqual(set(results), {"model_budget_exhausted"})
        self.assertEqual(self.calls, 0)

    def test_inflight_usage_stays_monotonic_and_closed_tokens_cannot_spend(self):
        started, proceed = __import__("threading").Event(), __import__("threading").Event()
        def delayed(*args):
            started.set()
            self.assertTrue(proceed.wait(3))
            return self.request(*args)
        proxy = ModelBudgetProxy(self.path, self.providers, request=delayed)
        token = proxy.register("assignment", "fixture", "fixture-model", 2000)
        body = {"model": "fixture-model", "messages": [{"role": "user", "content": "Approved scope"}], "max_tokens": 100}
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(proxy.complete, token, body)
            self.assertTrue(started.wait(3))
            self.assertEqual(proxy.usage("assignment")["costMicros"], 0)
            proxy.close("assignment")
            sealed = proxy.usage("assignment")["costMicros"]
            self.assertGreater(sealed, 0)
            proceed.set()
            pending.result()
        self.assertEqual(proxy.usage("assignment")["costMicros"], sealed)
        with self.assertRaises(ModelBudgetError):
            proxy.complete(token, body)
        proxy.reopen("assignment")
        proxy.complete(token, body)
        self.assertEqual(self.calls, 1)

    def test_nontext_and_multiple_completion_features_cannot_escape_the_meter(self):
        proxy = ModelBudgetProxy(self.path, self.providers, request=self.request)
        token = proxy.register("assignment", "fixture", "fixture-model", 2000)
        body = {"model": "fixture-model", "messages": [{"role": "user", "content": "Scope"}]}
        for extra in ({"n": 2}, {"modalities": ["audio"]}, {"web_search_options": {}}):
            with self.assertRaises(ModelBudgetError):
                proxy.complete(token, {**body, **extra})
        self.assertEqual(self.calls, 0)


if __name__ == "__main__":
    unittest.main()

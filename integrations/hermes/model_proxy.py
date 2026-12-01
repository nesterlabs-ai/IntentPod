"""Durable per-assignment model budgets for OpenAI-compatible providers.

Provider credentials stay in the bridge container. Workers receive only a scoped
proxy credential. Rates are operator-configured upper bounds in USD millionths
per token; unknown outcomes retain their full reservation.
"""
import hashlib
import contextlib
import hmac
import json
import math
import os
from pathlib import Path
import secrets
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, build_opener, HTTPRedirectHandler

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def urlopen(request, **kwargs):
    return build_opener(NoRedirect).open(request, **kwargs)
from urllib.parse import urlsplit


class ModelBudgetError(Exception):
    def __init__(self, code, status=409):
        self.code, self.status = code, status


class ModelBudgetProxy:
    def __init__(self, database, providers, *, request=None):
        self.database = str(database)
        self.providers = providers
        self.request = request or self._request
        with self.connect() as db:
            db.executescript("""
              CREATE TABLE IF NOT EXISTS model_budgets (
                assignment TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE,
                provider TEXT NOT NULL, model TEXT NOT NULL, limit_micros INTEGER NOT NULL
              );
              CREATE TABLE IF NOT EXISTS model_requests (
                assignment TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL,
                cost_micros INTEGER NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0, estimated INTEGER NOT NULL DEFAULT 1,
                response TEXT, PRIMARY KEY(assignment,id)
              );
            """)
            columns = {row[1] for row in db.execute("PRAGMA table_info(model_budgets)")}
            if "closed" not in columns:
                db.execute("ALTER TABLE model_budgets ADD COLUMN closed INTEGER NOT NULL DEFAULT 0")
        os.chmod(self.database, 0o600)

    @contextlib.contextmanager
    def connect(self):
        db = sqlite3.connect(self.database, timeout=30)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=FULL")
        try:
            with db:
                yield db
        finally:
            db.close()

    def register(self, assignment, provider, model, limit_micros):
        config = self.providers.get(provider, {})
        price = config.get("models", {}).get(model)
        if not price or any(type(price.get(key)) not in (int, float) or not math.isfinite(price[key]) or price[key] < 0 for key in ("inputMicrosPerToken", "outputMicrosPerToken")):
            raise ModelBudgetError("model_price_unconfigured", 503)
        if type(price.get("maxOutputTokens", 4096)) is not int or not 1 <= price.get("maxOutputTokens", 4096) <= 131072:
            raise ModelBudgetError("invalid_output_budget", 400)
        endpoint = urlsplit(config.get("baseUrl", ""))
        if endpoint.scheme != "https" or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment or not endpoint.hostname or not config.get("keyEnv") or not os.environ.get(config["keyEnv"]):
            raise ModelBudgetError("model_provider_unconfigured", 503)
        if type(limit_micros) is not int or limit_micros < 1:
            raise ModelBudgetError("invalid_model_budget", 400)
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            old = db.execute("SELECT * FROM model_budgets WHERE assignment=?", (assignment,)).fetchone()
            if old:
                if (old["provider"], old["model"], old["limit_micros"]) != (provider, model, limit_micros):
                    raise ModelBudgetError("model_budget_identity_conflict")
                return old["token"]
            token = secrets.token_urlsafe(32)
            db.execute("INSERT INTO model_budgets(assignment,token,provider,model,limit_micros) VALUES(?,?,?,?,?)", (assignment, token, provider, model, limit_micros))
            return token

    @staticmethod
    def _request(url, headers, body):
        request = Request(url, data=json.dumps(body).encode(), headers=headers)
        with urlopen(request, timeout=300) as response:
            data = response.read(8 * 1024 * 1024 + 1)
        if len(data) > 8 * 1024 * 1024:
            raise ModelBudgetError("model_response_too_large", 502)
        return json.loads(data)

    def complete(self, token, body):
        if not isinstance(body, dict) or not isinstance(body.get("messages"), list) or len(json.dumps(body).encode()) > 1024 * 1024:
            raise ModelBudgetError("invalid_model_request", 400)
        with self.connect() as db:
            budget = db.execute("SELECT * FROM model_budgets WHERE token=?", (token,)).fetchone()
        if not budget or budget["closed"]:
            raise ModelBudgetError("model_budget_unauthorized", 403)
        provider = self.providers[budget["provider"]]
        price = provider["models"][budget["model"]]
        if body.get("model") != budget["model"]:
            raise ModelBudgetError("model_not_authorized", 403)
        requested = body.get("max_completion_tokens", body.get("max_tokens", 4096))
        if type(requested) is not int or not 1 <= requested <= 131072:
            raise ModelBudgetError("invalid_output_budget", 400)
        maximum = min(requested, int(price.get("maxOutputTokens", 4096)))
        request = {**body, "stream": False, "max_tokens": maximum}
        request.pop("stream_options", None)
        request.pop("max_completion_tokens", None)
        # Bytes plus framing bound input token count for the configured text API.
        # Audio and image payload billing require a separate metered adapter.
        if any(isinstance(message.get("content"), list) for message in body["messages"] if isinstance(message, dict)):
            raise ModelBudgetError("multimodal_budget_unsupported", 400)
        if body.get("modalities", ["text"]) != ["text"] or any(key in body for key in ("audio", "web_search_options", "prediction")) or body.get("n", 1) != 1:
            raise ModelBudgetError("unmetered_feature_unsupported", 400)
        if any(not isinstance(message, dict) or message.get("content") is not None and not isinstance(message.get("content"), str) for message in body["messages"]):
            raise ModelBudgetError("invalid_model_request", 400)
        input_bound = len(json.dumps(request, ensure_ascii=False).encode()) + 1024
        reserved = math.ceil(input_bound * price["inputMicrosPerToken"] + maximum * price["outputMicrosPerToken"])
        fingerprint = hashlib.sha256(json.dumps(request, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT closed FROM model_budgets WHERE assignment=?", (budget["assignment"],)).fetchone()[0]:
                raise ModelBudgetError("model_budget_closed", 403)
            old = db.execute("SELECT * FROM model_requests WHERE assignment=? AND id=?", (budget["assignment"], fingerprint)).fetchone()
            if old:
                if old["state"] == "complete":
                    return json.loads(old["response"])
                raise ModelBudgetError("model_request_outcome_unknown")
            spent = db.execute("SELECT coalesce(sum(cost_micros),0) FROM model_requests WHERE assignment=?", (budget["assignment"],)).fetchone()[0]
            if spent + reserved > budget["limit_micros"]:
                raise ModelBudgetError("model_budget_exhausted", 402)
            db.execute("INSERT INTO model_requests(assignment,id,state,cost_micros) VALUES(?,?,'reserved',?)", (budget["assignment"], fingerprint, reserved))
        try:
            response = self.request(provider["baseUrl"].rstrip("/") + "/chat/completions", {"Authorization": "Bearer " + os.environ[provider["keyEnv"]], "Content-Type": "application/json"}, request)
            usage = response.get("usage", {})
            input_tokens, output_tokens = usage.get("prompt_tokens"), usage.get("completion_tokens")
            metered = type(input_tokens) is int and type(output_tokens) is int and 0 <= input_tokens <= input_bound and 0 <= output_tokens <= maximum
            cost = math.ceil(input_tokens * price["inputMicrosPerToken"] + output_tokens * price["outputMicrosPerToken"]) if metered else reserved
            with self.connect() as db:
                closed = db.execute("SELECT closed FROM model_budgets WHERE assignment=?", (budget["assignment"],)).fetchone()[0]
                if closed:
                    cost, metered = reserved, False
                db.execute("UPDATE model_requests SET state='complete',cost_micros=?,input_tokens=?,output_tokens=?,estimated=?,response=? WHERE assignment=? AND id=?", (cost, input_tokens if metered else 0, output_tokens if metered else 0, 0 if metered else 1, json.dumps(response), budget["assignment"], fingerprint))
            return response
        except HTTPError as error:
            if 400 <= error.code < 500 and error.code != 408:
                with self.connect() as db:
                    if not db.execute("SELECT closed FROM model_budgets WHERE assignment=?", (budget["assignment"],)).fetchone()[0]:
                        db.execute("DELETE FROM model_requests WHERE assignment=? AND id=?", (budget["assignment"], fingerprint))
            raise ModelBudgetError("model_provider_rejected", 503)
        except Exception:
            # The provider may have billed the request; retain its reservation.
            with self.connect() as db:
                db.execute("UPDATE model_requests SET state='unknown' WHERE assignment=? AND id=? AND state='reserved'", (budget["assignment"], fingerprint))
            raise ModelBudgetError("model_request_outcome_unknown", 503)

    def close(self, assignment):
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("UPDATE model_budgets SET closed=1 WHERE assignment=?", (assignment,))
            db.execute("UPDATE model_requests SET state='unknown' WHERE assignment=? AND state='reserved'", (assignment,))

    def reopen(self, assignment):
        with self.connect() as db:
            db.execute("UPDATE model_budgets SET closed=0 WHERE assignment=?", (assignment,))

    def usage(self, assignment):
        with self.connect() as db:
            row = db.execute("SELECT coalesce(sum(cost_micros),0),coalesce(sum(input_tokens),0),coalesce(sum(output_tokens),0),coalesce(sum(estimated),0) FROM model_requests WHERE assignment=? AND state!='reserved'", (assignment,)).fetchone()
        return {"costMicros": row[0], "inputTokens": row[1], "outputTokens": row[2], "evidence": {"id": "model-proxy:" + assignment, "source": "configured_upper_bound_model_meter", "quote": "Provider usage at configured rate ceilings; unknown/unmetered requests charged their full reservation. Estimated requests: " + str(row[3])}}


def start_model_proxy(proxy, port=3401):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            try:
                if self.path != "/v1/chat/completions":
                    raise ModelBudgetError("route_unavailable", 404)
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 1024 * 1024:
                    raise ModelBudgetError("invalid_model_request", 400)
                body = json.loads(self.rfile.read(size))
                bearer = self.headers.get("Authorization", "")
                if not bearer.startswith("Bearer "):
                    raise ModelBudgetError("model_budget_unauthorized", 403)
                result = proxy.complete(bearer[7:], body)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream" if body.get("stream") else "application/json")
                self.end_headers()
                if body.get("stream"):
                    for choice in result.get("choices", []):
                        for index, call in enumerate(choice.get("message", {}).get("tool_calls", [])):
                            call["index"] = index
                    chunks = [{"id": result.get("id"), "object": "chat.completion.chunk", "model": result.get("model"), "created": result.get("created", 0), "choices": [{"index": item.get("index", 0), "delta": item.get("message", {}), "finish_reason": item.get("finish_reason")} for item in result.get("choices", [])], "usage": result.get("usage")}]
                    self.wfile.write(("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode())
                else:
                    self.wfile.write(json.dumps(result).encode())
            except ModelBudgetError as error:
                self.send_response(error.status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"code": error.code, "message": error.code}}).encode())
            except (ValueError, TypeError):
                self.send_error(400)
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server

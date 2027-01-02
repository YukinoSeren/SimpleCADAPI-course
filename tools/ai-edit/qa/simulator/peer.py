"""Bounded, offline CLI peers for the two editor transports.

The stdin, stdout and argument boundaries match the installed-client adapter.
All account and model responses are fictitious and local. Never starts a
client, opens a socket, loads login state, executes a tool or reads CAD files.
"""
from decimal import Decimal
import json
from pathlib import Path
import re
import sys
import unicodedata

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cli import decode, input_data, respond

MODEL = "gpt-6.3-astra"
THREAD = "00000000-0000-4000-8000-000000000001"
TURN = "00000000-0000-4000-8000-000000000002"
CONFIG = {
    "approval_policy": "never",
    "project_doc_max_bytes": 0,
    "include_environment_context": False,
    "include_permissions_instructions": False,
    "model_provider": "sca_check",
    "skills.bundled.enabled": False,
    "skills.include_instructions": False,
    "features.apps": False,
    "features.plugins": False,
    "features.memories": False,
    "features.shell_tool": False,
    "features.request_permissions_tool": False,
    "analytics.enabled": False,
    "check_for_update_on_startup": False,
    "model_providers.sca_check.name": "OpenAI",
    "model_providers.sca_check.wire_api": "responses",
    "model_providers.sca_check.request_max_retries": 0,
    "model_providers.sca_check.stream_max_retries": 0,
    "model_providers.sca_check.supports_websockets": False,
    "model_providers.sca_check.requires_openai_auth": True,
}
FIELDS = {
    "status": {"type": "string", "enum": ["proposed", "advice", "clarify"]},
    "operation": {"type": "string", "enum": ["setDiameter", "setDepth", "setThickness", "none"]},
    "value": {"type": "number"},
    "unit": {"type": "string", "enum": ["mm", "cm", "in"]},
    "scope": {"type": "string", "enum": ["selected", "plate"]},
    "text": {"type": "string"},
}


def require(ok):
    if not ok:
        raise ValueError


def fields(obj, names):
    require(type(obj) is dict and set(obj) == set(names.split()))


def check_schema(obj):
    fields(obj, "type additionalProperties properties required")
    require(obj["type"] == "object" and obj["additionalProperties"] is False)
    require(obj["properties"] == FIELDS and obj["required"] == list(FIELDS))


def dump(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":"))


def emit(obj):
    sys.stdout.buffer.write(dump(obj).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


def safe_text(s):
    require(type(s) is str and s.strip() and len(s) <= 300)
    norm = unicodedata.normalize("NFKC", s)
    require(not any(unicodedata.category(c).startswith("C") or c in "/\\∕⁄" for c in norm))
    require(not re.search(r"(?i)(?:[a-z]:|\.\.|%(?:[0-9a-f]{2})|\.(?:pyw?|ipynb|json|db|step|stp)(?:$|[^a-z0-9]))", norm))


def answer(raw):
    """Only the one selected hole and up to six same-selection user turns."""
    require(type(raw) is str and 0 < len(raw.encode("utf-8")) <= 32768)
    msg = decode(raw)
    fields(msg, "text diameterMm depthMm shared prior")
    prior = msg.pop("prior")
    require(type(prior) is list and len(prior) <= 6)
    for value in [msg["text"], *prior]:
        safe_text(value)
    for field in ("diameterMm", "depthMm"):
        value = msg[field]
        require(type(value) in (int, Decimal) and 0 < value < 10000)
        if isinstance(value, Decimal):
            require(len(value.as_tuple().digits) <= 22 and abs(value.as_tuple().exponent) <= 24)
            require(Decimal(str(float(value))) == value)
            msg[field] = float(value)
    packet = {"instructions": "", "input": {"selected": [dict(target=0, **msg)], "prior": prior}}
    picked, history = input_data(dump(packet).encode("utf-8"))
    return respond(picked, history)


def instructions(text):
    require(type(text) is str and text.strip() and len(text) <= 8192)


def claude(args):
    if args == ["auth", "status", "--json"]:
        emit(dict(loggedIn=True, authMethod="claude.ai", apiProvider="firstParty", subscriptionType="pro"))
        return
    require(args[:7] == ["-p", "--output-format", "json", "--tools", "", "--no-session-persistence", "--json-schema"])
    require(args[8] == "--system-prompt" and args[10:12] == ["--strict-mcp-config", "--mcp-config"])
    require(args[13:] == ["--disable-slash-commands", "--setting-sources", "", "--max-turns", "1"])
    check_schema(decode(args[7]))
    instructions(args[9])
    require(decode(args[12]) == {"mcpServers": {}})
    result = answer(sys.stdin.buffer.read(32769).decode("utf-8"))
    emit(dict(type="result", subtype="success", is_error=False, structured_output=result,
              num_turns=1, duration_ms=1, total_cost_usd=0, session_id=THREAD, result=""))


def codex_args(args):
    require(args[:3] == ["app-server", "--stdio", "--strict-config"])
    require(len(args) == 3 + 2 * len(CONFIG))
    seen = set()
    for i in range(3, len(args), 2):
        k, sep, v = args[i+1].partition("=")
        require(args[i] == "-c" and sep and k in CONFIG and k not in seen)
        actual = decode(v)
        require(type(actual) is type(CONFIG[k]) and actual == CONFIG[k])
        seen.add(k)


def read_rpc(method, seen):
    data = sys.stdin.buffer.readline(65537)
    require(0 < len(data) <= 65536 and data.endswith(b"\n"))
    row = decode(data.decode("utf-8"))
    notification = method == "initialized"
    fields(row, "method params" if notification else "method params id")
    require(row["method"] == method and type(row["params"]) is dict)
    if not notification:
        require(type(row["id"]) is int and row["id"] >= 0 and row["id"] not in seen)
        seen.add(row["id"])
    return row.get("id"), row["params"]


def start_thread(p):
    fields(p, "model modelProvider serviceTier ephemeral isolatedDynamicTools approvalPolicy sandbox "
           "baseInstructions developerInstructions dynamicTools environments allowProviderModelFallback useSearchMcp")
    require(p["model"] == MODEL and p["modelProvider"] == "sca_check" and p["serviceTier"] == "default")
    require(p["ephemeral"] is True and p["isolatedDynamicTools"] is True)
    require(p["approvalPolicy"] == "never" and p["sandbox"] == "read-only")
    require(p["dynamicTools"] == [] and p["environments"] == [])
    require(p["allowProviderModelFallback"] is False and p["useSearchMcp"] is False)
    instructions(p["baseInstructions"])
    instructions(p["developerInstructions"])
    thread = dict(id=THREAD, ephemeral=True, environments=[], turns=[], parentThreadId=None,
                  forkedFromId=None, path=None, status={"type": "idle"})
    return dict(model=MODEL, modelProvider="sca_check", serviceTier="default", thread=thread,
                approvalPolicy="never", isolatedDynamicTools=True, instructionSources=[], sandbox={"type": "readOnly"})


def start_turn(p):
    fields(p, "threadId serviceTierForTurn input environments outputSchema")
    require(p["threadId"] == THREAD and p["serviceTierForTurn"] == "default" and p["environments"] == [])
    require(type(p["input"]) is list and len(p["input"]) == 1)
    item = p["input"][0]
    fields(item, "type text text_elements")
    require(item["type"] == "text" and item["text_elements"] == [])
    check_schema(p["outputSchema"])
    return answer(item["text"])


def codex(args):
    codex_args(args)
    seen = set()
    seq, p = read_rpc("initialize", seen)
    fields(p, "clientInfo capabilities")
    info = p["clientInfo"]
    require(type(info) is dict and {"name", "version"} <= set(info) <= {"name", "version", "title"})
    require(all(type(v) is str and 0 < len(v) <= 100 for v in info.values()))
    fields(p["capabilities"], "experimentalApi")
    require(p["capabilities"]["experimentalApi"] is True)
    emit(dict(id=seq, result={"userAgent": "sca-offline-peer"}))
    _, p = read_rpc("initialized", seen)
    require(p == {})
    seq, p = read_rpc("account/read", seen)
    fields(p, "refreshToken")
    require(p["refreshToken"] is False)
    emit(dict(id=seq, result=dict(account=dict(type="chatgpt", planType="pro"), requiresOpenaiAuth=True)))
    seq, p = read_rpc("account/rateLimits/read", seen)
    fields(p, "excludeResetCreditDetails supportsLunaReserve")
    require(p["excludeResetCreditDetails"] is True and p["supportsLunaReserve"] is False)
    limit = dict(primary={"usedPercent": 45}, secondary=None, credits=dict(hasCredits=False, unlimited=False, balance="0"),
                 rateLimitReachedType=None, spendControlReached=None)
    emit(dict(id=seq, result=dict(ordinaryUsageAllowed=True, rateLimitsByLimitId={"codex": limit}, rateLimits=limit)))
    seq, p = read_rpc("model/list", seen)
    fields(p, "limit includeHidden")
    require(type(p["limit"]) is int and 0 < p["limit"] <= 100 and p["includeHidden"] is False)
    emit(dict(id=seq, result=dict(data=[dict(model=MODEL, id=MODEL)], nextCursor=None)))
    seq, p = read_rpc("thread/start", seen)
    emit(dict(id=seq, result=start_thread(p)))
    seq, p = read_rpc("turn/start", seen)
    proposal = start_turn(p)
    emit(dict(id=seq, result={"turn": {"id": TURN, "status": "inProgress"}}))
    emit(dict(method="item/completed", params=dict(threadId=THREAD, turnId=TURN,
              item=dict(type="agentMessage", id="reply", text=dump(proposal)))))
    emit(dict(method="turn/completed", params=dict(threadId=THREAD, turn=dict(id=TURN, status="completed"))))


def main():
    try:
        require(sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode)
        kind, *args = sys.argv[1:]
        require(kind in ("codex", "claude"))
        (codex if kind == "codex" else claude)(args)
        return 0
    except (ValueError, TypeError, IndexError, KeyError, ArithmeticError, RecursionError, OSError):
        sys.stderr.buffer.write(b"OFFLINE_PEER_REJECTED\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

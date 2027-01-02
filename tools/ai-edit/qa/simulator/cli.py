"""Offline protocol fixture. No credentials, filesystem access, environment, network, or tools."""
from dataclasses import dataclass, replace
from decimal import Decimal
import json
from pathlib import PureWindowsPath, PurePosixPath
import re
import sys
import unicodedata

DIAMETER = "setDiameter"
DEPTH = "setDepth"
THICKNESS = "setThickness"
FACTORS = {"mm": Decimal(1), "cm": Decimal(10), "in": Decimal("25.4")}
UNITS = {"mm": "mm", "毫米": "mm", "cm": "cm", "厘米": "cm", "in": "in", "英寸": "in"}
UNIT = r"(?:毫米|厘米|英寸|mm|cm|in)"
NUMBER = re.compile(r"(?P<value>(?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,3})?)(?P<unit>" + UNIT + r")?")
HOLES = {"这个孔", "这一个孔", "选中的孔", "选中孔", "此孔", "当前孔", "所选孔", "这个盲孔",
         "选中的这个孔", "这个圆孔", "该孔", "这个孔口", "孔口", "这个安装孔", "孔", "当前选中的孔",
         "选中的孔口", "所选孔口", "我选中的孔", "选中这个孔", "该盲孔", "该圆孔"}
PLATES = {"板", "这块板", "这个板", "板件", "安装板", "本板", "这个板件", "这块安装板", "这块", "该板"}
FIELDS = {"孔口直径": DIAMETER, "孔径": DIAMETER, "直径": DIAMETER, "ø": DIAMETER,
          "φ": DIAMETER, "孔深": DEPTH, "深度": DEPTH, "板厚": THICKNESS, "厚度": THICKNESS}
# (relative multiplier, implied dimension, required direction for an absolute value)
VERBS = {k: (0, None, 0) for k in ("改为", "改成", "调整为", "调整到", "调整至", "改到", "调到", "调至",
                                    "调成", "设为", "设置为", "设成", "变成", "换成", "改至", "为", "到", "")}
for words, sign, field in (
        ("增加 增大 加 +", 1, None), ("减小 减少 减 -", -1, None),
        ("扩 扩大 扩孔 放大 加大 调大 改大 变大 大", 1, DIAMETER),
        ("加深 深", 1, DEPTH), ("减浅 调浅 变浅 缩短 浅", -1, DEPTH),
        ("加厚 增厚", 1, THICKNESS), ("减薄", -1, THICKNESS)):
    for verb in words.split():
        VERBS[verb] = (sign, field, 0)
        if verb not in {"+", "-", "深", "大", "浅"}:
            for suffix in ("到", "至"):
                VERBS[verb + suffix] = (0, field, sign)
VERBS.update({"扩为": (0, DIAMETER, 1), "增至": (0, None, 1), "减至": (0, None, -1)})
OTHER = {"其余", "其他", "其它", "其余孔", "其他孔", "其它孔", "其余的孔", "其他的孔", "其它的孔"}
GUARDS = OTHER | {"孔深", "深度", "直径", "孔径", "孔位", "位置", "底面", "板厚"}
# Use one noun vocabulary for the main instruction and separate scope replies.
SINGULAR = (HOLES - {"孔", "孔口"}) | {"它"}
ONLY = re.compile(r"(?:只|仅|就)(?:要)?(?:改|修改|调整|改动|变更)?(?:" +
                  "|".join(re.escape(s) for s in sorted(SINGULAR)) + r")")
LOCATION = r"(?:这里|这儿|此处|该处|这个孔|此孔|这块板|板件|孔边|板边|这段|这个位置|这部分|这个零件|这个部位|这块区域)"
WEAKNESS = (r"(?:的)?(?:壁厚|孔壁|板厚)?(?:似乎|感觉|看起来|好像|有点)?"
            r"(?:太薄|很薄|偏薄|薄弱|不够厚|强度不足|刚度不够|容易弯曲|不够结实|不够牢固|太软)(?:了)?")
REINFORCE = (r"(?:能不能|能否|如何|怎么|请|麻烦|建议)?(?:帮我|帮忙)?"
             r"(?:加固|加强|增强强度|增强刚度|提高刚度|提高强度|补强|让它更结实)(?:一下|点)?")
REINFORCEMENT_ADVICE = re.compile(
    r"(?:" + LOCATION + r"?" + WEAKNESS + r"[,;。]?)?" + REINFORCE +
    LOCATION + r"?(?:吗|呢|的建议)?")
PRESERVE = re.compile(r"(?:保持)?(.{1,40}?)(?:均|都|全部)?(?:保持|维持)?(?:不变|不动|不改)")
SOFT = re.compile(r"(?:请帮我|麻烦帮我|麻烦你|请你|帮我|请|麻烦|我想|我要|能否)?(?:把|将)?")
QUESTION = "请说明一个修改对象、一个尺寸和单位，例如所选孔的直径或孔深。"


class Unsure(ValueError):
    pass


def reply(message, status="clarify"):
    return {"status": status, "operation": "none", "value": 0, "unit": "mm",
            "scope": "selected", "text": message}


@dataclass(frozen=True)
class Intent:
    field: str
    relative: int = 0
    direction: int = 0
    number: Decimal | None = None
    unit: str | None = None
    guards: frozenset = frozenset()
    restricted: bool = False


def normalize(text):
    if type(text) is not str or not 1 <= len(text) <= 300:
        raise Unsure(QUESTION)
    text = unicodedata.normalize("NFKC", text).lower().strip()
    if (re.search(r"(?<=[0-9.])[\s,;。]+(?=[0-9.])", text) or
            any(unicodedata.category(c).startswith("C") and c not in "\r\n\t" for c in text)):
        raise Unsure(QUESTION)
    return re.sub(r"\s+", "", text).rstrip("。!?！？")


def constraints(clause):
    if ONLY.fullmatch(clause):
        return True, set()
    if clause == "固定底面":
        return False, {"底面"}
    match = PRESERVE.fullmatch(clause)
    if not match:
        return None
    names = re.split(r"和|与|及|、", match[1])
    if any(k not in GUARDS for k in names):
        return None
    return bool(OTHER.intersection(names)), set(names)


def dimension(stem, implied):
    if not stem:
        return implied
    for name, field in FIELDS.items():
        if stem.endswith(name):
            subject = stem.removesuffix(name).removesuffix("的")
            allowed = PLATES if field == THICKNESS else HOLES
            if not subject or subject in allowed or subject in {"它", "这个", "该", "此", "所选", "选中", "当前", "选中的"}:
                if implied and field != implied:
                    raise Unsure("动作和尺寸名称不一致，请只指定一个尺寸。")
                return field
    if implied and (stem in (PLATES if implied == THICKNESS else HOLES) or stem == "它"):
        return implied
    raise Unsure(QUESTION)


def action(prefix, previous):
    text = SOFT.sub("", prefix, count=1)
    restricted = False
    for token in ("只修改", "仅修改", "只改", "仅改", "只调整", "仅调整"):
        if text.startswith(token):
            text = text[len(token):]
            restricted = any(text.startswith(k) for k in SINGULAR)
            break
    for verb in sorted(VERBS, key=len, reverse=True):
        if not text.endswith(verb):
            continue
        # The last character of 孔深 names a dimension, not an increment.
        if verb == "深" and text.endswith("孔深"):
            continue
        if verb in ("加", "减") and text.endswith(("增加", "减少")):
            continue
        relative, implicit, direction = VERBS[verb]
        stem = text.removesuffix(verb).removesuffix("再")
        if stem in HOLES and verb in {"增大", "增大到", "增大至"}:
            implicit = DIAMETER
        if previous and previous.number is None and stem in HOLES and previous.field != THICKNESS and not implicit:
            stem = ""
        field = dimension(stem, implicit)
        if field is not None:
            return Intent(field, relative, direction, restricted=restricted)
        if not previous or previous.number is not None:
            raise Unsure(QUESTION)
        if not verb and previous.relative:
            relative = previous.relative
        return Intent(previous.field, relative, direction or previous.direction,
                      guards=previous.guards, restricted=restricted or previous.restricted)
    raise Unsure(QUESTION)


def parse(text, previous):
    text = normalize(text)
    guards, restricted, pieces = set(), False, []
    for part in re.split(r"[,;。]", text):
        if not part:
            continue
        extra = constraints(part)
        if extra:
            restricted |= extra[0]
            guards.update(extra[1])
        else:
            pieces.append(part)
    if not pieces and previous and (guards or restricted):
        item = previous
    elif len(pieces) != 1:
        raise Unsure(QUESTION)
    else:
        phrase = pieces[0]
        only_unit = re.fullmatch(r"(?:单位(?:是|为)?)?(" + UNIT + r")", phrase)
        if only_unit and previous and previous.number and not previous.unit:
            item = replace(previous, unit=UNITS[only_unit[1]])
        else:
            numbers = list(NUMBER.finditer(phrase))
            if len(numbers) > 1:
                raise Unsure("检测到多个尺寸，请分开说明并确认当前要改哪一项。")
            if numbers:
                hit = numbers[0]
                suffix = phrase[hit.end():]
                if suffix:
                    extra = constraints(suffix)
                    if not extra:
                        raise Unsure(QUESTION)
                    restricted |= extra[0]
                    guards.update(extra[1])
                item = action(phrase[:hit.start()], previous)
                item = replace(item, number=Decimal(hit["value"]), unit=UNITS.get(hit["unit"]))
            else:
                vague = re.fullmatch(r"(.+?)(?:一下|一点儿?|点|一些|多少|改一下|调整一下)?", phrase)
                if not vague:
                    raise Unsure(QUESTION)
                item = action(vague[1], None)
                # “再大一点” asks for a target size. A bare numeric follow-up
                # specifies that size. In contrast “孔径增加” expects a delta.
                keep_delta = item.field == THICKNESS or phrase == vague[1]
                item = replace(item, direction=item.direction or item.relative,
                               relative=item.relative if keep_delta else 0)
    return replace(item, restricted=item.restricted or restricted, guards=item.guards | frozenset(guards))


def proposal(item, picked):
    if any(FIELDS.get(g) == item.field for g in item.guards):
        raise Unsure("修改目标与保留条件冲突，请明确哪个尺寸允许变化。")
    if item.field == THICKNESS:
        if item.relative:
            raise Unsure("尚无当前板厚，请先确认底面基准并给出绝对板厚和单位。")
        if item.restricted or not item.guards <= {"底面", "孔深", "深度", "孔径", "直径", "孔位", "位置"}:
            raise Unsure("改变板厚会影响整板。请确认板件范围和固定底面。")
    elif "底面" in item.guards:
        raise Unsure("请明确要保持的是板底面还是孔底位置。")
    if item.number is None or not item.unit:
        raise Unsure("请补充明确的目标尺寸和单位，并说明要保持不变的部分。")
    if item.number <= 0:
        raise Unsure("请提供大于零的尺寸或变化量。")
    value, unit = item.number, item.unit
    mm = value * FACTORS[unit]
    if item.field != THICKNESS:
        base = picked["diameterMm" if item.field == DIAMETER else "depthMm"]
        if item.relative:
            value = mm = Decimal(base) + item.relative * mm
            unit = "mm"
        if item.direction and (mm - base) * item.direction <= 0:
            raise Unsure("尺寸变化与指定方向不一致，请核对目标值。")
        if abs(mm - base) <= Decimal("0.01"):
            raise Unsure("目标值与当前尺寸相同或过近，请确认尺寸。")
        if item.field == DIAMETER and mm < base:
            raise Unsure("当前只支持扩大孔径。请确认目标直径和保留项。")
        if picked["shared"] and not item.restricted:
            raise Unsure("这个尺寸由多个孔共用。是否只修改所选孔，并保持其他孔不变？")
    if not 0 < mm < 1000 or mm != mm.quantize(Decimal("0.001")):
        raise Unsure("请核对单位、尺寸和精度，并给出可用的毫米值。")
    return {"status": "proposed", "operation": item.field, "value": float(value),
            "unit": unit, "scope": "plate" if item.field == THICKNESS else "selected", "text": ""}


def respond(picked, prior):
    try:
        text = normalize(picked["text"])
        if REINFORCEMENT_ADVICE.fullmatch(text):
            return reply("假设材料和支承不变、只受静载，可比较局部加厚与增设加强筋。需先确认载荷、最小壁厚和装配间隙，当前无法判断是否安全或给出具体尺寸。", "advice")
        if re.fullmatch(r"(?:请|帮我|请帮我)?(?:评估|分析|判断|看看|给出|提供)?(?:一下)?"
                        r"(?:这个孔|此孔|这块板|板件|这个零件|修改后|改后|扩孔后|加深后|这个孔改大后)?的?(?:强度|刚度|承载能力)"
                        r"(?:够不够|足够吗|够吗|是否足够|如何|怎么样|建议|安全吗|有影响吗|不够怎么办|能保证吗)?", text):
            return reply("若按静载估算，仍需确认材料、载荷、约束和最小壁厚。建议先核算应力和安全系数，当前无法判断是否安全。", "advice")
        prev = None
        for earlier in prior:
            try:
                prev = parse(earlier, prev)
            except Unsure:
                prev = None
        return proposal(parse(text, prev), picked)
    except Unsure as exc:
        return reply(str(exc))


def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def invalid(_):
    raise ValueError


def decode(data):
    return json.loads(data, parse_float=Decimal, parse_constant=invalid, object_pairs_hook=unique)


def input_data(raw):
    if not raw or len(raw) > 32768:
        raise ValueError
    req = decode(raw.decode("utf-8"))
    if (type(req) is not dict or set(req) != {"instructions", "input"} or
            type(req["instructions"]) is not str or len(req["instructions"]) > 8192):
        raise ValueError
    items = req["input"]
    if type(items) is not dict or set(items) != {"selected", "prior"}:
        raise ValueError
    selected, prior = items["selected"], items["prior"]
    if (type(selected) is not list or len(selected) != 1 or type(prior) is not list or
            len(prior) > 6 or any(type(p) is not str or len(p) > 300 for p in prior)):
        raise ValueError
    picked = selected[0]
    if (type(picked) is not dict or set(picked) != {"target", "text", "shared", "diameterMm", "depthMm"} or
            type(picked["target"]) is not int or picked["target"] != 0 or
            type(picked["text"]) is not str or type(picked["shared"]) is not bool):
        raise ValueError
    for key in ("diameterMm", "depthMm"):
        v = picked[key]
        if type(v) not in (Decimal, int) or not 0 < v < 100000:
            raise ValueError
        if type(v) is Decimal and (len(v.as_tuple().digits)>22 or abs(v.as_tuple().exponent)>24):
            raise ValueError
    return picked, prior


def validate_args(args):
    prefix = ["codex", "exec", "--ephemeral", "--sandbox", "read-only", "--output-schema"]
    if args[:6] == prefix and len(args) in (9, 11):
        path = args[6]
        if (len(path) > 4096 or not (PureWindowsPath(path).is_absolute() or PurePosixPath(path).is_absolute())
                or args[7:] not in (["--skip-git-repo-check", "-"],
                                    ["--skip-git-repo-check", "--model", "gpt-6.3", "-"])):
            raise ValueError
        return "codex"
    prefix = ["claude", "-p", "--output-format", "json", "--tools", "",
              "--no-session-persistence", "--json-schema"]
    if args[:8] == prefix and len(args) == 9 and len(args[8]) <= 16384:
        schema = decode(args[8])
        if type(schema) is not dict or schema.get("type") != "object":
            raise ValueError
        return "claude"
    raise ValueError


def main():
    try:
        protocol = validate_args(sys.argv[1:])
        selected, prior = input_data(sys.stdin.buffer.read(32769))
        result = respond(selected, prior)
        if protocol == "claude":
            result = {"type": "result", "subtype": "success", "is_error": False,
                      "structured_output": result}
        wire = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    except (ValueError, TypeError, ArithmeticError, UnicodeError, RecursionError):
        sys.stderr.buffer.write(b"SIMULATOR_INVALID_REQUEST\n")
        return 2
    sys.stdout.buffer.write(wire + b"\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

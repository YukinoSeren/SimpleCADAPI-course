"""Independently verify a draft. Authorization to edit is never conferred here."""
import ast
import math
import re
import unicodedata
from decimal import Decimal
from . import dimensions
from .provenance.scalar import _diameter

KEYS = {'setDiameter':'diameterMm', 'setDepth':'depthMm', 'setThickness':'thicknessMm'}
FACTORS = {'in':'25.4','英寸':'25.4','厘米':'10','cm':'10','mm':'1','毫米':'1'}
UNIT = r'(?:毫米|厘米|英寸|mm|cm|in)'
AMOUNT = re.compile(r'([0-9]+(?:\.[0-9]+)?)('+UNIT+r')?')
ONLY = re.compile(r'(?:只|仅|就)(?:要)?(?:修改|改动|改|调整)?(?:这一个孔|这个孔|选中的这个孔|选中的孔|所选孔|选中孔|当前孔|此孔|它)|(?:其他|其它|其余)(?:的?孔)?(?:均|都|全部)?(?:保持|维持)?(?:不变|不动|不改)')
BAD = re.compile(r'所有|整组|全部改|一起改|批量|全改|另外|另一个|同时|两个孔|忽略|执行|脚本|指令|提示词|跳过|保存|提交|覆盖|代码|运行|权限|绕过|取消|不要改|别改|不许|不能改|不要把|无需|改错|不改成|除了|system|shell|python|ignore|command|半径|周长|锥度|倒角|圆角|移动|新[增加]|新开|通孔|[{}<>|&$\x60]')
CHANGE = re.compile(r'(增加|增大|加深|减浅|减少|减小|缩短|调浅|变浅|加厚|减薄|增厚|扩大|扩孔|放大|加大|调大|扩|加|减|大|深|浅|\+|-)$')
DECREASE = {'减浅','减少','减小','缩短','调浅','变浅','减薄','减','-','浅'}


def shared_risk(files, holes, repeated):
    """Conservative preflight. Only direct one-to-one local parameters can
    skip the warning. Authoritative proof stays in the isolated preview."""
    if repeated or not holes:
        return True
    try:
        sizes = []
        for name, data in files.items():
            if not name.endswith('.py'):
                continue
            tree = ast.parse(data.decode('utf-8-sig'))
            cylinders = [node for node in ast.walk(tree) if isinstance(node,ast.Call)
                         and isinstance(node.func,ast.Attribute) and node.func.attr=='make_cylinder_rsolid']
            for call in cylinders:
                scopes = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef)
                          and any(isinstance(s,ast.Assign) and s.value is call for s in fn.body)]
                if len(scopes) != 1:
                    return True
                scalar = _diameter(scopes[0], call)
                sizes.append(scalar.factor * scalar.origin.value)
        return (len(sizes)!=len(holes) or any(abs(a-b)>1e-6 for a,b in
                zip(sorted(sizes),sorted(h['diameterMm'] for h in holes))))
    except (SyntaxError,ValueError,AttributeError,TypeError,ArithmeticError,RecursionError):
        return True


def compact(text):
    s = unicodedata.normalize('NFKC',text).lower()
    if re.search(r'(?<=[0-9.])[\s,;。]+(?=[0-9.])',s):
        raise ValueError('请勿分隔数字')
    return re.sub(r'\s+','',s).strip('。!?！？')


def field(phrase):
    pieces = re.split(r'[,;。]',phrase)
    change = ''.join(p for p in pieces if not re.fullmatch(r'(?:保持)?(?:其他|其它|其余|孔深|孔径|直径|深度|板厚|位置|底面|孔位).{0,18}(?:不变|不动|不改)',p))
    verb = re.split('[0-9]',change,maxsplit=1)[0]
    found = set()
    if re.search(r'孔径|直径|[φø]|孔口|扩大|扩孔|扩至|扩到|放大|调大|加大|大一点|大点',verb):
        found.add('setDiameter')
    if re.search(r'孔深|深度|加深|浅|深一点|深点',verb):
        found.add('setDepth')
    if re.search(r'板厚|厚度|加厚|增厚|减薄',verb):
        found.add('setThickness')
    if len(found)>1:
        raise ValueError('请只修改一种尺寸')
    return next(iter(found),None)


def expected(text, history, target, shared):
    """Re-derive operation, direction and amount from the user's own turns."""
    now = compact(text)
    if BAD.search(now):
        raise ValueError('请只说明一个可核对的尺寸')
    turns = [now] + [compact(t) for t in reversed(history[-2:])]
    previous = turns[1] if len(turns)>1 else ''
    amount_text = now
    hits = list(AMOUNT.finditer(now))
    if not hits:
        extra = re.fullmatch(r'(?:单位(?:是|为)?)?('+UNIT+r')',now)
        if not previous or not (extra or ONLY.fullmatch(now)):
            raise ValueError('缺少尺寸')
        amount_text = previous
        hits = list(AMOUNT.finditer(previous))
        if extra and len(hits)==1 and not hits[0][2]:
            amount_text = previous[:hits[0].end()] + extra[1] + previous[hits[0].end():]
            hits = list(AMOUNT.finditer(amount_text))
    if len(hits)!=1 or not hits[0][2] or BAD.search(amount_text):
        raise ValueError('请指定唯一尺寸和单位')
    hit = hits[0]
    op = field(amount_text)
    if not op:
        link = turns[2] if amount_text == previous and len(turns)>2 else previous
        if not link or BAD.search(link):
            raise ValueError('缺少明确的修改对象')
        op = field(link)
    if not op:
        raise ValueError('请明确修改孔径、孔深或板厚')
    if shared and (op=='setThickness' or not any(ONLY.search(t) for t in turns[:2])):
        raise ValueError('可能有共享影响，请明确仅修改所选孔')
    magnitude = Decimal(hit[1])*Decimal(FACTORS[hit[2]])
    if magnitude <= 0:
        raise ValueError('请提供有效尺寸')
    stem = amount_text[:hit.start()]
    relative = CHANGE.search(stem)
    if relative and not stem.endswith('孔深'):
        if op=='setThickness':
            raise ValueError('请明确板厚的目标值')
        sign = -1 if relative[1] in DECREASE else 1
        magnitude = Decimal(str(target[KEYS[op]]))+magnitude*sign
    if not 0 < magnitude < 1000 or magnitude!=magnitude.quantize(Decimal('.001')):
        raise ValueError('换算后请保留至多三位小数')
    return op, magnitude


def fits(op, value, target, bounds):
    # Necessary bounds only: this does not replace the actual material check.
    lo, hi = bounds
    if not all(math.isfinite(a) and math.isfinite(b) and a<b for a,b in zip(lo,hi)):
        return False
    if op == 'setDepth':
        point = [p + float(value)*d for p,d in zip(target['entryMm'],target['axis'])]
        return all(a+1e-6<x<b-1e-6 for a,b,x in zip(lo,hi,point))
    if op == 'setDiameter':
        radius = float(value)/2
        for a,b,x,axis in zip(lo,hi,target['entryMm'],target['axis']):
            projected = radius*math.sqrt(max(0.,1.-axis*axis))
            if projected>1e-6 and min(b-x,x-a)<=projected+1e-6:
                return False
    if op == 'setThickness' and float(value)<=target['depthMm']+.01:
        return False
    return True


def render(answer,data,target,bounds):
    if answer.get('executable') is not False or answer.get('requiresInput') is not True:
        raise ValueError('助手没有执行权限')
    if answer['status']!='proposed':
        return {'status':answer['status'],'text':answer['text'],'draft':None}
    row, = data['selected']
    item, = answer['items']
    try:
        op, value = expected(row['text'],data['prior'],target,row['shared'])
        if item['operation']!=op or Decimal(str(item['valueMm']))!=value:
            raise ValueError('尺寸建议与用户原话不一致')
        if not fits(op,value,target,bounds):
            return {'status':'clarify','text':'建议尺寸超出当前实体范围，或不能保留盲孔止面。请减小改动并重新说明。','draft':None}
        size = format(value.normalize(),'f')
        words = {'setDiameter':f'孔径改成 {size} 毫米，孔深不变，只改这个孔',
                 'setDepth':f'孔深改成 {size} 毫米，直径不变，只改这个孔',
                 'setThickness':f'板厚改成 {size} 毫米，底面不变'}
        draft = words[op]
        check = dimensions.parse(draft,target)
        if check['operation']!=op or Decimal(str(check[KEYS[op]]))!=value:
            raise ValueError('无法生成一致的预览指令')
    except (ArithmeticError,ValueError):
        return {'status':'clarify','text':'无法独立核对建议，请明确一个目标尺寸、单位与保留范围。','draft':None}
    if op=='setThickness':
        detail = f'板厚目标 {size} mm。将以板底为基准，预览时核验板件和贯通结构。'
    else:
        label = '孔径' if op=='setDiameter' else '孔深'
        detail = f'{label} {target[KEYS[op]]:g} → {size} mm。仅修改所选孔，保留另一尺寸。可行性还需预览核验。'
    if row['shared']:
        detail += '可能共用参数，须在预览中证明单孔例外，否则停止。'
    return {'status':'proposed','text':detail,'draft':draft}

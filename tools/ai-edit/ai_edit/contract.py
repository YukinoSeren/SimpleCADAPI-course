"""Small, closed v1 protocol. Input text never becomes a command or source."""
from hashlib import sha256
import json
import math
import re


def digest(data):
    if not isinstance(data,bytes):
        data=json.dumps(data,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode()
    return sha256(data).hexdigest()


def exact(d, keys):
    if not isinstance(d,dict) or set(d)!=set(keys.split()):
        raise ValueError('请求字段不完整或含未知字段')
    return d


def decode(data):
    def unique(pairs):
        if len(dict(pairs))!=len(pairs):
            raise ValueError('JSON 字段重复')
        return dict(pairs)
    def guard(item,depth):
        if depth>10 or (type(item) is float and not math.isfinite(item)):
            raise ValueError('嵌套或数值超限')
        if isinstance(item,(list,dict)):
            if len(item)>80: raise ValueError('条目过多')
            for v in item.values() if isinstance(item,dict) else item: guard(v,depth+1)
        if isinstance(item,str) and len(item.encode())>4096:
            raise ValueError('文本过长')
    if len(data)>65536: raise ValueError('请求超限')
    try:
        result=json.loads(data.decode('utf8'),object_pairs_hook=unique)
    except RecursionError as exc:
        raise ValueError('嵌套超限') from exc
    if not isinstance(result,dict): raise ValueError('需要对象')
    guard(result,0)
    return result


def check_pick(p):
    exact(p,'bindingId occurrenceKey definitionBindingKey topologyToken kind sceneGeneration poseRevision localPointMm')
    if not all(isinstance(p[k],str) and 0<len(p[k].encode())<=512 for k in ('bindingId','occurrenceKey','definitionBindingKey','topologyToken')):
        raise ValueError('缺少命中身份')
    if p['kind'] not in ('edge','face') or not re.fullmatch(p['kind']+r'_[0-9]+',p['topologyToken']):
        raise ValueError('请点圆边或孔壁')
    if not all(type(p[k]) is int and 0<=p[k]<2**53 for k in ('sceneGeneration','poseRevision')):
        raise ValueError('无效帧')
    pos=p['localPointMm']
    if not isinstance(pos,list) or len(pos)!=3 or not all(type(v) in (float,int) and abs(v)<1e8 for v in pos):
        raise ValueError('无效点击点')
    return p


def intent(text):
    if not isinstance(text,str) or len(text)>300: raise ValueError('要求过长')
    if re.search(r'(?<=[0-9.])[\s，,。；;]+(?=[0-9.])',text):
        raise ValueError('直径数字有分隔符，请用连续数字和小数点')
    cleaned=re.sub(r'[\s，,。；;]','',text)
    match=re.fullmatch(r'(?:把|将)?(?:这个孔|此孔|所选孔)?的?(?:孔径|直径|[ØøΦφ])(?:改到|改成|改为|设为|为|到)?'
                       r'([1-9][0-9]{0,2}(?:\.[0-9]{1,3})?)(?:mm|毫米)?(?:保持)?孔深不变'
                       r'(?:只改|仅改|仅修改|只修改)(?:这一个孔|这个孔|所选孔|此孔|选中孔)',cleaned,re.I)
    if not match:
        raise ValueError('请明确绝对直径、孔深和单孔范围，例如“直径改到 8 mm，孔深不变，只改这个孔”。')
    return dict(requestText=text,operation='setDiameter',diameterMm=float(match[1]),scope='single',keepDepth=True)

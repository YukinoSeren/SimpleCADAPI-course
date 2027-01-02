"""Closed, local interpretation of one explicit dimension; validate the full sentence."""
import re
from decimal import Decimal
from .contract import intent

_FIELD=r'(?P<field>孔径|直径|[ØøΦφ]|深度|孔深)'
_AMOUNT=r'(?P<number>(?:0|[1-9]\d{0,2})(?:\.\d{1,3})?)(?P<unit>mm|毫米|厘米|cm|英寸|in)'
_COMMAND=re.compile(r'(?:请)?(?:把|将)?(?:这个孔|这一个孔|此孔|所选孔|选中孔)?的?'+_FIELD+
                    r'(?P<verb>改到|改成|改为|调整到|调至|设为|设置为|为|到|增加|增大|加深|减少|减小|缩短|加|减|\+|-)?'+
                    _AMOUNT+r'(?P<limit>.*)',re.I)
def convert(m):
    amount=Decimal(m['number'])*Decimal({'厘米':'10','cm':'10','英寸':'25.4','in':'25.4'}.get(m['unit'].lower(),'1'))
    if not 0<amount<1000 or amount!=amount.quantize(Decimal('.001')):
        raise ValueError('换算后请给出正数尺寸，至多三位小数')
    return amount

def parse(text,target):
    if not isinstance(text,str) or not text.strip() or len(text)>300:raise ValueError('请输入明确的修改要求')
    try:return intent(text)
    except ValueError:pass
    if re.search(r'(?<=[\d.])[\s，,。；;]+(?=[\d.])',text):raise ValueError('尺寸数字不能分隔')
    compact=re.sub(r'[\s，,。；;]','',text)
    if '圆角' in compact or '倒R' in compact.upper():
        corner=re.fullmatch(r'(?:把|将)?(?:这块板|本板)(?:的)?局部X(正|负)Y(正|负)角的竖边倒R'+_AMOUNT+r'圆角',compact,re.I)
        if not corner:raise ValueError('请明确板件局部 X、Y 象限、竖边和圆角半径，例如“将这块板局部X正Y正角的竖边倒R2毫米圆角”')
        return dict(requestText=text,operation='addCornerFillet',scope='singlePlate',diameterMm=target['diameterMm'],
                    fillet=dict(corner=[1 if corner[i]=='正' else -1 for i in (1,2)],radiusMm=float(convert(corner))))
    rib=re.fullmatch(r'(?:请)?(?:把|将)?(?:这块板的|本板的)?(?:加强筋厚度|筋厚度|筋厚)(?:改为|改成|改到|设为)'+_AMOUNT+
                     r'(?:筋中心不变|保持居中|中心不变|中面不变)',compact,re.I)
    if rib:
        return dict(requestText=text,operation='setRibWidth',scope='singlePlate',
                    diameterMm=target['diameterMm'],ribWidthMm=float(convert(rib)))
    slot=re.fullmatch(r'(?:请)?(?:把|将)?(?:这块板的|本板的)?(?:矩形)?通槽宽度(?:改为|改成|改到|设为)'+_AMOUNT+
                      r'(?:槽中心不变|保持居中|中心不变)',compact,re.I)
    if slot:
        return dict(requestText=text,operation='setSlotWidth',scope='singlePlate',
                    diameterMm=target['diameterMm'],slotWidthMm=float(convert(slot)))
    if '新增' in compact or '新开' in compact or '打一个' in compact:
        return added_bore(text,compact,target)
    plate=re.fullmatch(r'(?:请)?(?:把|将)?(?:这块|这个|该)?(?:板子|板件|安装板)?(?:的)?(?:板厚|厚度)?'
                       r'(?P<verb>加厚|增厚|减薄|厚度增加|增加|减少|改成|改为|调整为|设为)'+_AMOUNT+
                       r'(?:(?:固定底面|底面不变|底面固定|保持底面不变))?(?:(?:保持)?(?:通孔|通槽|通孔和通槽)(?:保持|继续)?贯通)?',compact,re.I)
    if plate and (plate['verb'] in ('加厚','增厚','减薄') or '板厚' in compact or '厚度' in compact):
        if len(target.get('axis',()))!=3 or any(abs(x-y)>1e-7 for x,y in zip(target['axis'],[0,0,-1])):raise ValueError('请在板件顶面的竖直盲孔上指定板件')
        value=convert(plate)
        origin=Decimal(str(target['entryMm'][2]))
        if plate['verb'] in ('加厚','增厚','增加','厚度增加'):value=origin+value
        if plate['verb'] in ('减薄','减少'):value=origin-value
        if not 0<value<1000 or abs(value-origin)<=Decimal('.01'):raise ValueError('请指定有效板厚')
        return dict(requestText=text,operation='setThickness',diameterMm=target['diameterMm'],
                    thicknessMm=float(value),scope='singlePlate',datum='localZ0')
    move=re.fullmatch(r'(?:请)?(?:把|将)?(?:这个孔|此孔|所选孔|选中孔)(?:沿|向)局部(?P<axis>[XY])'
                      r'(?:轴)?(?P<sign>正|负)(?:方)?向(?:移动|平移|移)'+_AMOUNT+r'(?:孔径和孔深不变)?',compact,re.I)
    if move:
        shift=float(convert(move))*(1 if move['sign']=='正' else -1)
        return dict(requestText=text,operation='moveBore',diameterMm=target['diameterMm'],
                    offsetMm=[shift,0] if move['axis'].upper()=='X' else [0,shift],scope='single')
    m=_COMMAND.fullmatch(compact)
    if not m:raise ValueError('请指定一个孔的直径或深度、尺寸和单位。多项要求请分开说明。')
    deep=m['field'] in ('深度','孔深')
    fixed='(?:直径|孔径)' if deep else '(?:孔深|深度)'
    others=r'(?:其余|其他)(?:的)?孔'
    limits=r'(?:保持)?(?:'+fixed+r'和'+others+'|'+others+'和'+fixed+'|'+fixed+'|'+others+r')(?:都|均)?(?:保持)?不变'
    only=r'(?:只改|仅改|仅修改|只修改)(?:这一个孔|这个孔|所选孔|此孔|选中孔)'
    if not re.fullmatch('(?:'+limits+')?(?:'+only+')?',m['limit']):
        raise ValueError('保留条件或共享范围需要澄清，请明确只改所选孔的一个尺寸')
    unit=m['unit'].lower()
    amount=Decimal(m['number'])*Decimal({'厘米':'10','cm':'10','英寸':'25.4','in':'25.4'}.get(unit,'1'))
    if amount<=0:raise ValueError('尺寸必须大于零')
    verb=m['verb']
    if not deep and verb=='加深':raise ValueError('请确认要改孔深还是孔径')
    before=Decimal(str(target['depthMm' if deep else 'diameterMm']))
    if verb in ('增加','增大','加深','加','+'):amount=before+amount
    if verb in ('减少','减小','缩短','减','-'):amount=before-amount
    if not 0<amount<1000 or amount!=amount.quantize(Decimal('.001')):raise ValueError('换算后需要 0 到 1000 mm 之间、至多三位小数的明确尺寸')
    if deep:
        if abs(amount-before)<=Decimal('.01'):raise ValueError('目标孔深与现状相同或在容差内')
        return dict(requestText=text,operation='setDepth',diameterMm=target['diameterMm'],
                    depthMm=float(amount),scope='single',keepDiameter=True)
    if amount<=before+Decimal('.01'):raise ValueError('当前仅开放扩径，请指定比原直径更大的值')
    return dict(requestText=text,operation='setDiameter',diameterMm=float(amount),scope='single',keepDepth=True)

def archive(text,target,pick,head,request):
    from uuid import uuid4
    return dict(id=uuid4().hex,revision=1,target=target,pick=pick,original=text,head=head,
                messages=[dict(role='user',revision=1,text=text)],after=[],choices=[],intent=request)



def added_bore(text,compact,target):
    fail='请指定所选孔为基准、局部 X 或 Y 方向与偏移量、新盲孔直径及孔深。默认从同一上表面垂直向下。'
    size=r'((?:0|[1-9][0-9]{0,2})(?:\.[0-9]{1,3})?)(毫米|mm|cm|厘米)'
    axis=r'([XY])(?:轴)?(正|负)(?:方)?向偏移'+size
    m=re.fullmatch(r'以(?:这个孔|此孔|所选孔)为基准沿局部('+axis+r')(?:和?(?:沿)?(?:局部)?('+axis+
                   r'))?(?:新增|新开|打一个)直径'+size+r'(?:孔深|深度|深)'+size+r'的盲孔',compact,re.I)
    if not m:raise ValueError(fail)
    def mm(index):
        value=Decimal(m[index])*(10 if m[index+1].lower() in ('cm','厘米') else 1)
        if not 0<value<1000:raise ValueError(fail)
        return float(value)
    offset=[0.,0.]
    for i in (2,7):
        if m[i]:
            k='XY'.index(m[i].upper())
            if offset[k]:raise ValueError(fail)
            offset[k]=mm(i+2)*(-1 if m[i+1]=='负' else 1)
    return dict(requestText=text,operation='addBlindBore',scope='singlePlate',
                diameterMm=target['diameterMm'],newBore=dict(offsetMm=offset,diameterMm=mm(11),depthMm=mm(13)))

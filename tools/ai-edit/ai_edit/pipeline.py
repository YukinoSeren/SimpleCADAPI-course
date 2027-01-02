"""Independent geometry contract, traced rewrite, equivalence, controlled edit and native checks."""
from __future__ import annotations

import ast
from collections import Counter
import difflib
from .plan_guard import validate_candidate, validate_equivalent
from .provenance.history import validate_history
from pathlib import Path

from . import acceptance, isolation, gateway
from .contract import digest
from .studio import WORKER, rebuild
from .native import SESSION


def _overrides(tree, name):
    slots = [n for n in ast.walk(tree) if isinstance(n,ast.Assign) and len(n.targets)==1
             and isinstance(n.targets[0],ast.Name) and n.targets[0].id==name]
    if len(slots)!=1 or not isinstance(slots[0].value,ast.Dict):
        raise ValueError('覆盖表不可证明')
    value=ast.literal_eval(slots[0].value)
    if len(value)!=len(slots[0].value.keys): raise ValueError('重复覆盖')
    slots[0].value=ast.Dict(keys=[],values=[])
    return value


def review_plan(files,plan,contract):
    if 'failure' in plan: raise ValueError(plan['failure'])
    path=plan['path']
    if path not in files or Path(path).name!=path or not path.endswith('.py') or digest(files[path])!=plan['originalSha256']:
        raise ValueError('源文件身份或范围不符')
    b=plan['binding']
    if b.get('parameterImpact',{}).get('shared') and not b.get('memberKey'):
        raise ValueError('共享半径影响多处，未取得单孔成员证据，暂停修改')
    if plan['level']!='L2' or not b.get('memberKey') or not b.get('chain') or not b.get('history'):
        raise ValueError('只接受有来源与成员证据的 L2 孔组')
    if b['finishedDepthMm']!=contract.target['depthMm'] or b['radiusMm']*2!=contract.diameter_mm:
        raise ValueError('成品要求与改写结果矛盾')
    old=files[path].decode()
    equivalent=plan['equivalent']
    edited=plan['candidate']
    validate_equivalent(old,equivalent,b)
    target=contract.target
    if (b['path'] != path or any(b.get(k)!=target.get(k) or not target.get(k)
                                for k in ('definitionId','occurrenceKey','definitionBindingKey'))):
        raise ValueError('成员来源与冻结的原生定位不一致')
    validate_history(b, target)
    for field,text in [('equivalent',equivalent),('candidate',edited)]:
        if digest(text.encode())!=b[field+'Sha256']: raise ValueError('改写摘要不符')
    validate_candidate(equivalent, edited, b['memberKey'], contract.diameter_mm / 2)
    a,eq,cand=map(ast.parse,(old,equivalent,edited))
    def effects(tree):
        return Counter(ast.dump(n.func) if isinstance(n,ast.Call) else ast.dump(n)
                      for n in ast.walk(tree) if isinstance(n,(ast.Import,ast.ImportFrom,ast.Call)))
    introduced=effects(eq)-effects(a)
    allowed={ast.dump(ast.parse(s,mode='eval').body) for s in
             ('tuple','len','set','ValueError','_sca_radius_mm.get','set(_sca_radius_mm).issubset')}
    if effects(a)-effects(eq) or set(introduced)-allowed:
        raise ValueError('等价重构含未知调用')
    source=_overrides(eq,b['overrideName'])
    changed=_overrides(cand,b['overrideName'])
    if (ast.dump(eq)!=ast.dump(cand) or changed!={**source,b['memberKey']:contract.diameter_mm/2}
            or edited==equivalent):
        raise ValueError('单孔覆盖超出批准作用域')
    patch=''.join(difflib.unified_diff(old.splitlines(True),edited.splitlines(True),fromfile=path,tofile=path,n=2))
    return path,patch


def execute(files,entry,binding,live,request,pick,stop,log,stage,folder,*,baseline):
    def active(label):
        gateway.active(stop)
        stage(label)
    def stats():
        record={}
        log.setdefault('workers',[]).append(record)
        return record
    active('冻结独立验收合同')
    from types import SimpleNamespace
    dimensions = {key: request.get(key) for key in ("depthMm", "thicknessMm", "offsetMm",
                                                     "newBore", "slotWidthMm", "ribWidthMm", "fillet")}
    if sum(v is not None for v in dimensions.values()) > 1:
        raise ValueError("请分开要求不同类型的修改")
    req=dict(packet=baseline,pick=pick,identity={k:live[k] for k in SESSION},
             diameter=request['diameterMm'], **dimensions, version=log['baseRevision'])
    if pick['bindingId'] != binding.binding_id:
        raise ValueError('点击身份与原件不符')
    result=isolation.run(Path(__file__).with_name("contract_worker.py"),req,
                         cancel=stop,stats=log.setdefault("freezeWorker",{}))
    if 'failure' in result:
        raise ValueError(result['failure'])
    desc=result['contract']
    if (result['input']!=digest(req) or desc['modelVersion']!=req['version']
            or desc['diameterMm']!=req['diameter']
            or any(value is not None and desc[key] != value for key, value in dimensions.items())
            or desc['target']['occurrenceKey']!=pick['occurrenceKey']):
        raise ValueError('冻结合同与当前要求不一致')
    contract=SimpleNamespace(target=desc['target'],diameter_mm=req['diameter'])
    log['contract']=desc
    log['contractDigest']=digest(log['contract'])
    active('追溯布尔操作和成员来源')
    from .saved_input import make_plan
    override=any(k.endswith('.params.json') for k in files) and req['thicknessMm'] is not None
    plan=isolation.run(WORKER,dict(op='saved-plan' if override else 'plan',entry=entry,target=contract.target,
                       diameterMm=contract.diameter_mm,slotBefore=desc.get('slotBefore'),
                       ribBefore=desc.get('ribBefore'),**dimensions),
                       files=files,cancel=stop,stats=stats())
    only_diameter = all(value is None for value in dimensions.values())
    if override:
        plan,path,patch=make_plan(files,entry,plan,contract.target,req['thicknessMm'])
    elif plan.get('level')=='L2' and only_diameter:
        path,patch=review_plan(files,plan,contract)
    else:
        from .plate import review
        path,patch=review(files,plan,contract.target,contract.diameter_mm,depth_mm=req['depthMm'],
                          thickness_mm=req['thicknessMm'], offset_mm=req['offsetMm'],
                          new_bore=req['newBore'], slot_width=req['slotWidthMm'],
                          slot_before=desc.get('slotBefore'), rib_width=req['ribWidthMm'],
                          rib_before=desc.get('ribBefore'), fillet=req['fillet'])
    b=log['source']=plan['binding']
    log.update(path=path,patch=patch,level=plan['level'])
    active('离线核对单孔计划')
    if only_diameter:
        log['proposal']=gateway.propose(request,{**contract.target,'toolEndMm':b.get('toolEndMm')},stop,log['attempts'],journal=folder)
    else:
        log['proposal']=dict(origin='local',operation=b['sourceInfo']['operation'],**dimensions)
    active('检查原始参数与等价重构')
    inputs=dict(before=baseline,pick=pick,identity={k:live[k] for k in SESSION})
    if plan['level'] in ('L1','L3'):
        # No transformation at all. Broker review already re-derived the byte patch.
        if files[path]!=plan['equivalent'].encode():raise ValueError('非原始基线')
        log['baselineSourceDigest']=digest(files[path])
    else:
        _,test=rebuild({**files,path:plan['equivalent'].encode()},entry,stop,stats(),
                       comparison=dict(inputs,kind='equivalent'))
        log['equivalence']=test
        if not test['ok'] or test.get('geometryComplete') is not True: raise ValueError('等价重构未通过 '+str(test['errors'])[:160])
        acceptance.require_complete(test, require_step=False)
    new=plan['candidate'].encode()
    active('隔离重建并核验差体、装配和 STEP')
    candidate,report=rebuild({**files,path:new},entry,stop,stats(),folder=folder,
        comparison=dict(inputs,kind='candidate',diameter=contract.diameter_mm,**dimensions,
                        version=log['baseRevision'],contractDigest=log['contractDigest']))
    log['report']=report
    if not report.get('ok') or report.get('geometryComplete') is not True or not report.get('step',{}).get('ok') or not report.get('targetAfter'):
        raise ValueError('独立验收未通过 '+str(report['errors'])[:200])
    gateway.active(stop)
    acceptance.require_complete(report, step_dir=folder)
    if digest(report['contract']) != log['contractDigest']:
        raise ValueError('验收合同与冻结要求不符')
    return candidate,{path:new}

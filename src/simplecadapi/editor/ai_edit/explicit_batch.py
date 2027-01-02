"""Combine disjoint L1 values only after an independent trace and review for each pick."""
from __future__ import annotations
import ast
from .contract import digest
from .geometry.validation import at_entry
from .plan_guard import _Source
from . import conflicts

def require(ok):
    if not ok:raise ValueError('独立参数的读写、成员、保留项或顺序无法同时满足')

def inspect(ops,bindings,contracts):
    require(1<=len(ops)==len(bindings)==len(contracts)<=4)
    common=bindings[0]
    seen=set()
    impacts={}
    changed=set()
    expected={}
    base=contracts[0]['parts'][common['occurrenceKey']]['measurements']
    remaining={i:h['diameterMm'] for i,h in enumerate(base) if h['blind']}
    rows=[]
    for op,b,c in zip(ops,bindings,contracts,strict=True):
        require(b['level']=='L1' and b['parameterImpact']['shared'] is False and b['callCount']==1
                and b['sourceInfo']['operation']=='setDiameter' and b['uses']==[b['occurrenceKey']]
                and b['writeSet']==[b['origin']] and b['readers'] and b['memberKey'] not in changed
                and b['originalSha256']==b['equivalentSha256'] and b['radiusMm']*2==c['diameterMm']
                and all(b[k]==common[k] for k in ('originalSha256','path','scope','definitionId',
                                                'definitionBindingKey','occurrenceKey')))
        require(op['ids'][0]==op['id'] and set(op['after'])<=seen and not set(op['ids'])&seen)
        seen.update(op['ids'])
        changed.add(b['memberKey'])
        h=op['target']
        require(digest(h)==digest(c['target']) and op['intent']['diameterMm']==c['diameterMm']
                and all(h[k]==b[k] for k in ('definitionId','definitionBindingKey','occurrenceKey')))
        point,=[i for i in remaining if at_entry(base[i],h)]
        require(point not in expected)
        expected[point]=c['diameterMm']
        rows.append((point,op['intent'].get('keepOtherDiameterMm')))
        impact=conflicts._impact(op)
        impact['writeSet'].append('parameter/'+digest(b['origin']))
        impact['sourceWrites']=b['writeSet']
        impact['unknowns']=[]
        impacts[op['id']]=impact
    final={**remaining,**expected}
    for point,keep in rows:
        require(keep is None or all(abs(d-keep)<=.01 for i,d in final.items() if i!=point))
    pending=ops[0].get('pending',[])
    for op in ops:
        for other in list(ops)+pending:
            if other is not op:require(conflicts._pair(op,other) is None)
    require(not conflicts.access_edges(impacts))
    return dict(impacts=impacts,edges=[],protectedIds=[r['id'] for r in pending],
                targets=[dict(entryMm=base[i]['entryMm'],diameterMm=d) for i,d in final.items()])

def dimensions(after,targets):
    holes=[h for h in after if h['blind']]
    require(len(holes)==len(targets))
    import math
    for ref in targets:
        found,=[h for h in holes if math.dist(h['entryMm'],ref['entryMm'])<1e-6]
        require(abs(found['diameterMm']-ref['diameterMm'])<=.01)
        holes.remove(found)

def prefixes(original,bindings):
    src=_Source(original)
    edits=[]
    for b in bindings:
        origin,=[n for n in ast.walk(src.tree) if isinstance(n,ast.Constant) and src.record(n)==b['origin']]
        start,end=src.bounds(origin)
        new=repr(b['sourceInfo']['parameterValueMm']).encode()
        require(digest(src.raw[:start]+new+src.raw[end:])==b['candidateSha256'])
        require(all(end<=a or start>=z for a,z,_ in edits))
        edits.append((start,end,new))
        candidate=src.raw
        for p,q,replacement in sorted(edits,reverse=True):
            candidate=candidate[:p]+replacement+candidate[q:]
        ast.parse(candidate.decode())
        yield candidate.decode()

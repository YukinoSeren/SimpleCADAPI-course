"""Trusted editor presentation handshake. Frame counters come from the view, not the loader."""
from time import monotonic
from uuid import uuid4

from .contract import exact
from .studio import Conflict

COUNTERS = ('frameId','sceneGeneration','viewportGeneration','poseRevision')


def frame(body):
    return {key: body[key] for key in ('bindingId', *COUNTERS)}


def valid(body):
    return (all(type(body[k]) is int and 0 <= body[k] < 2**53 for k in COUNTERS)
            and body['frameId'] and body['sceneGeneration'])


def update(job, pair, action, body):
    job.check()
    if job.status != 'ready' or pair.get('loaded') != {'A','B'}:
        raise Conflict('模型尚未就绪')
    if action == 'begin-view':
        exact(body,'side sequence')
        seq = body['sequence']
        if (body['side'] not in ('A','B') or type(seq) is not int or
                not pair.get('sequence',0) < seq < 2**53):
            raise Conflict('视图切换已过期')
        job.receipt = None
        pair.update(sequence=seq, side=body['side'], challenge=uuid4().hex,
                    deadline=monotonic()+120, landed=None)
        return {'challenge':pair['challenge']}

    exact(body,'challenge bindingId sceneDigest frameId sceneGeneration viewportGeneration poseRevision')
    if (not pair.get('challenge') or body['challenge'] != pair['challenge']
            or monotonic() >= pair['deadline'] or not valid(body)):
        raise Conflict('画面凭据已过期，请重新选择视图')
    target, binding, _ = pair['sides'][pair['side']]
    if body['bindingId'] != binding.binding_id or body['sceneDigest'] != target.digest:
        raise Conflict('呈现的模型身份不符')
    actual = frame(body)
    last = pair.get('lastFrame')
    if last:
        if pair['landed'] == actual:
            return {'ready':True}
        if (actual['frameId'] <= last['frameId']
                or any(actual[k] < last[k] for k in COUNTERS[1:])
                or (pair['landed'] is None and actual['sceneGeneration'] <= last['sceneGeneration'])
                or (pair['landed'] and actual['sceneGeneration'] != last['sceneGeneration'])):
            raise Conflict('画面版本回退或场景已切换')
    job.receipt = None
    pair['landed'] = pair['lastFrame'] = actual
    return {'ready':True}


def require_current(pair, body):
    if (pair.get('side') != 'B' or not valid(body) or pair.get('landed') != frame(body)
            or monotonic() >= pair.get('deadline',0)):
        raise Conflict('未核实当前 B 侧呈现帧')

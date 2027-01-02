"""Offline stand-in. It receives a semantic proposal, never code, paths, credentials or tools."""
import json
import sys

packet=json.loads(sys.stdin.buffer.read(65536))
assert packet['protocol']=='sca-local-proposal-1'
print(json.dumps({'status':'proposed','operation':'setDiameter','scope':'single',
                  'diameterMm':packet['desiredMm'],'depthMm':packet['finishedDepthMm']}))

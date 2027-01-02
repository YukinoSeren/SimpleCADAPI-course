"""Offline A13 value-level tests. No editor, provider, CAD kernel or storage required."""
from copy import deepcopy
from itertools import permutations
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src-course/src/simplecadapi/editor'))
from ai_edit import board, conflicts

EXACT = '直径改到 {} mm，孔深不变，只改这个孔'


def hit(slot=0, *, face=False, pitch=18, diameter=5):
    kind = 'face' if face else 'edge'
    entry = [pitch * slot, 0, 9]
    common = dict(bindingId='live', occurrenceKey='occ/stock', definitionBindingKey='def/geometry',
                  kind=kind, topologyToken=f'{kind}_{slot}')
    pick = dict(**common, localPointMm=[entry[0], diameter / 2, 9], sceneGeneration=1, poseRevision=11)
    target = dict(**common, definitionId='stock', blind=True, wallToken=f'face_{slot}', entryMm=entry,
                  bottomMm=[entry[0], 0, 1], depthMm=8, diameterMm=diameter)
    return pick, target


def add(rows, n, text, **kwargs):
    pick, target = hit(n, **kwargs)
    return board.change(rows, dict(op='add', pick=pick, text=text), target=target)


def edit(rows, n, op='message', **kwargs):
    return board.change(rows, dict(id=rows[n]['id'], op=op, **kwargs))


def bind(slot, dia):
    return dict(level='L2', path='stock.py', scope='stock', unit='mm',
                originalSha256='original', equivalentSha256='same',
                definitionBindingKey='def/geometry', definitionId='stock',
                occurrenceKey='occ/stock', uses=['occ/stock'],
                members=[dict(key=f'A{i}', pointMm=[i*18, 0], radiusMm=2.5) for i in range(4)],
                overrideName='_sca_radius_mm', origin=dict(line=1), table=dict(line=2),
                readers=[dict(line=5)], writeSet=[dict(line=2),dict(line=5)],
                parameterImpact=dict(scope='member'), memberKey=f'A{slot}', radiusMm=dia/2)


class Threads(unittest.TestCase):
    def test_empty_list_and_local_draft(self):
        self.assertFalse(board.analyse([])['operations'])
        a = add([], 0, '')
        self.assertIsNone(a[0]['intent'])
        self.assertFalse(board.analyse(a)['included'])
        with self.assertRaises(ValueError):
            edit(a, 0, text='')
        b = edit(a, 0, text=EXACT.format(8))
        self.assertEqual(EXACT.format(8), b[0]['original'])
        self.assertEqual([a[0]['id']], board.analyse(b)['included'])
        self.assertEqual([], edit(b, 0, 'remove'))

    def test_two_threads_keep_independent_requirements(self):
        first = add([], 0, '这里太薄了，帮我加固')
        first[0]['head'] = {'versionId':'V0'}
        text = first[0]['messages'][-1]['text']
        for term in ('1 mm', '0.5 mm', '假设', '未生成', '干涉'):
            self.assertIn(term, text)
        self.assertFalse(first[0]['choices'])
        self.assertIsNone(first[0]['intent'])
        both = add(first, 1, EXACT.format(7))
        graph = board.analyse(both)
        self.assertTrue(graph['partial'])
        self.assertEqual([both[1]['id']], graph['included'])
        prior = deepcopy(both)
        working = edit(both, 0, text='这个孔大一点')
        changed = edit(working, 1, text='改成 8 mm')
        self.assertEqual(working[0], changed[0])
        self.assertEqual(8, changed[1]['intent']['diameterMm'])
        self.assertEqual(EXACT.format(7), changed[1]['original'])
        self.assertEqual('V0', changed[0]['head']['versionId'])
        self.assertIsNone(changed[0]['intent'])
        chosen = edit(changed, 0, 'choose', choice=changed[0]['choices'][1]['id'])
        self.assertEqual('这里太薄了，帮我加固', chosen[0]['original'])
        self.assertEqual(6, chosen[0]['intent']['diameterMm'])
        self.assertEqual(3, chosen[0]['revision'])
        self.assertEqual(changed[1], chosen[1])
        self.assertEqual(prior, both)
        self.assertEqual(chosen, json.loads(json.dumps(chosen,allow_nan=False)))
        self.assertFalse(board.analyse(chosen)['partial'])

    def test_assumptions_track_actual_measurements(self):
        rows = add([], 0, '这个孔大一点', diameter=6.25)
        self.assertFalse(rows[0]['intent'])
        self.assertEqual([6.75, 7.25], [c['diameterMm'] for c in rows[0]['choices']])
        self.assertIn('假设', rows[0]['messages'][-1]['text'])
        self.assertIn('单侧多切', rows[0]['messages'][-1]['text'])
        updated = edit(rows, 0, 'choose', choice=rows[0]['choices'][0]['id'])
        self.assertEqual(6.75, updated[0]['intent']['diameterMm'])
        self.assertEqual([], updated[0]['choices'])

    def test_stale_choice_other_thread_and_change_of_target(self):
        rows = add(add([], 0, '这个孔大一点'), 1, '这个孔大一点')
        stale = rows[0]['choices'][0]['id']
        with self.assertRaises(ValueError):
            edit(rows, 1, 'choose', choice=stale)
        changed = edit(rows, 0, text='这个孔大一点')
        with self.assertRaises(ValueError):
            edit(changed, 0, 'choose', choice=stale)
        selected = edit(rows, 0, 'choose', choice=stale)
        with self.assertRaises(ValueError):
            edit(selected, 0, 'choose', choice=stale)
        pick, target = hit(3)
        reset = board.change(selected, dict(op='repick', id=rows[0]['id'], pick=pick), target=target)
        self.assertFalse(reset[0]['intent'])
        self.assertFalse(reset[0]['choices'])
        self.assertEqual(rows[0]['target'], reset[0]['messages'][-2]['previousTarget'])
        self.assertIsNone(edit(reset, 0, text='改到 7 mm')[0]['intent'])

    def test_relative_not_cumulative(self):
        a = add(add([], 0, '再加 1 mm'), 0, '直径增加1毫米')
        self.assertFalse(board.analyse(a)['included'])
        for n in (0, 1):
            a = edit(a, n, 'choose', choice=a[n]['choices'][0]['id'])
        operation, = board.analyse(a)['operations']
        self.assertEqual(6, operation['intent']['diameterMm'])
        self.assertEqual(2, len(operation['ids']))

    def test_ambiguous_or_out_of_scope(self):
        for text in ('再加 1', '删除其他任务', '加厚 1 cm', '直径 1 2 mm，孔深不变，只改这个孔',
                     EXACT.format(4), EXACT.format('5.001'), EXACT.format(7)+'，同时修改其他孔',
                     '不要把这个孔改大一点', '<img src="file://arbitrary"/>', '强度改到 8 mm'):
            with self.subTest(text=text):
                row, = add([], 0, text)
                self.assertFalse(row['choices'])
                self.assertIsNone(row['intent'])
        for text in (None, True, 'a'*301, '\0'):
            with self.assertRaises(ValueError):
                add([], 0, text)

    def test_protocol_and_limits(self):
        rows = []
        for i in range(4):
            rows = add(rows, i, '')
        with self.assertRaises(ValueError):
            add(rows, 4, '')
        for i in range(4):
            rows = add(rows, i, '')
        with self.assertRaises(ValueError):
            add(rows, 0, '')
        for op, kwargs in [('move',dict(index=False)), ('move',dict(index=8)),
                           ('message', dict(text='改成7 mm', signature='invalid')),
                           ('depends',dict(after=['not-in-list'])),
                           ('depends',dict(after=[rows[0]['id']])),
                           ('depends',dict(after=rows[1]['id'])),
                           ('depends',dict(after=[rows[1]['id']]*2))]:
            with self.subTest(op=op), self.assertRaises(ValueError):
                edit(rows, 0, op, **kwargs)
        with self.assertRaises(ValueError):
            board.change([], dict(op='add',pick=hit(1)[0],text=EXACT.format(7)), target=hit(0)[1])


class ExecutionGraph(unittest.TestCase):
    def test_contradiction_partial_equivalence_and_resolution(self):
        r = add(add(add([], 0, EXACT.format(7)), 1, EXACT.format(6)), 0, EXACT.format(8), face=True)
        a, b, c = [x['id'] for x in r]
        g = board.analyse(r)
        self.assertEqual([b], g['included'])
        self.assertEqual([a, c], g['excluded'])
        self.assertTrue(g['partial'])
        proof = conflicts.recheck(g['operations'], [bind(1, 6)])
        self.assertEqual([a, c], proof['protectedIds'])
        self.assertEqual({'A0':5, 'A1':6, 'A2':5, 'A3':5}, proof['finalDiameterMm'])
        self.assertEqual([b,c], board.analyse(edit(r,0,'remove'))['included'])
        solved = board.analyse(edit(r, 2, text=EXACT.format(7)))
        self.assertFalse(solved['partial'])
        self.assertEqual([a,c], solved['operations'][0]['ids'])
        self.assertEqual(2, len(solved['operations']))
        proof = conflicts.recheck(solved['operations'], [bind(0, 7), bind(1, 6)])
        self.assertEqual({'A0':7, 'A1':6, 'A2':5, 'A3':5}, proof['finalDiameterMm'])
        for impact in proof['impacts'].values():
            for key in ('readSet', 'writeSet', 'affectedOccurrences', 'regions', 'acceptance'):
                self.assertTrue(impact[key])
            self.assertEqual([], impact['unknowns'])

    def test_global_invariant_is_not_lost_on_merge_or_clarification(self):
        base = add([], 0, EXACT.format(7))
        rows = add(base, 0, EXACT.format(7)+'，其余孔最终都保持 Ø5')
        operation, = board.analyse(rows)['operations']
        self.assertEqual(5, operation['intent']['keepOtherDiameterMm'])
        wrong = bind(0, 7)
        wrong['members'][2]['radiusMm'] = 2.75
        with self.assertRaisesRegex(ValueError, '末态'):
            conflicts.recheck([operation], [wrong])
        changed = edit(rows, 1, text='改为7 mm')
        all_items = add(changed, 2, EXACT.format(8))
        self.assertFalse(board.analyse(all_items)['included'])

    def test_order_cycle_dependents_and_unrelated(self):
        rows = []
        for i in range(4):
            rows = add(rows, i, EXACT.format(7))
        a, b, c, d = [x['id'] for x in rows]
        rows = edit(rows, 0, 'depends', after=[b])
        rows = edit(rows, 2, 'depends', after=[a])
        graph = board.analyse(rows)
        self.assertEqual([b,a,c,d], graph['included'])
        with self.assertRaises(ValueError):
            edit(rows, 1, 'remove')
        cyclic = edit(rows, 1, 'depends', after=[a])
        graph = board.analyse(cyclic)
        self.assertEqual([[a,b,a]], graph['cycles'])
        self.assertEqual([d], graph['included'])
        self.assertEqual([a,b,c], graph['excluded'])
        self.assertEqual([d,b,a,c], board.analyse(edit(rows, 3, 'move', index=0))['included'])
        self.assertTrue(all(row['revision'] == 1 for row in cyclic))

    def test_shortest_cycle_and_alias_dependencies(self):
        rows = []
        for i in range(3):
            rows = add(rows, i, EXACT.format(7))
        a,b,c = [x['id'] for x in rows]
        rows = edit(rows, 0, 'depends', after=[b,c])
        rows = edit(rows, 1, 'depends', after=[a])
        rows = edit(rows, 2, 'depends', after=[b])
        self.assertEqual([[a,b,a]], board.analyse(rows)['cycles'])
        other = add(add(add([],0,EXACT.format(8)),1,EXACT.format(7)),0,EXACT.format(8))
        x,y,z = [t['id'] for t in other]
        other = edit(other, 2, 'depends', after=[y])
        g = board.analyse(other)
        self.assertEqual([y,x,z], g['included'])
        with self.assertRaisesRegex(ValueError, '次序'):
            conflicts.recheck(g['operations'][::-1], [bind(0,8), bind(1,7)])

    def test_source_scope_and_pending_guards(self):
        graph = board.analyse(add(add([], 0, EXACT.format(7)), 1, EXACT.format(6)))
        for mutation in [dict(writeSet=[]),dict(level='L1'),dict(memberKey='A0'),
                         dict(scope='different'),dict(radiusMm=2.625), dict(uses=['stock','second']),
                         dict(parameterImpact={'scope':'default'}), dict(originalSha256='changed')]:
            with self.subTest(**mutation), self.assertRaises(ValueError):
                conflicts.recheck(graph['operations'], [bind(0,7),{**bind(1,6),**mutation}])
        blocked = board.analyse(add(add([],0,EXACT.format(7)),1,'待定'))
        blocked['operations'][0]['pending'][0]['target'] = hit(0)[1]
        with self.assertRaisesRegex(ValueError,'未决'):
            conflicts.recheck(blocked['operations'], [bind(0,7)])

    def test_combined_regions_intersect(self):
        rows = add(add([], 0, EXACT.format(8)), 1, EXACT.format(8), pitch=7.5)
        self.assertFalse(board.analyse(rows)['included'])
        self.assertIn('连通', board.analyse(rows)['edges'][0]['reason'])

    def test_synthetic_read_after_write_and_shared_default(self):
        uses = dict(drill=dict(writeSet=['depth'],readSet=['plate.top']),
                    thicken=dict(writeSet=['plate.top'],readSet=['plate.bottom']))
        edges = conflicts.access_edges(uses)
        self.assertEqual((['thicken','drill'],[]),conflicts.schedule(list(uses), edges))
        uses['drill']['writeSet'].append('shared')
        uses['thicken']['writeSet'].append('shared')
        self.assertEqual(([],[]), conflicts.schedule(list(uses), conflicts.access_edges(uses)))

    def test_exhaustive_four_node_graphs(self):
        # Independent oracle: transitive closure, no topological sort or BFS.
        nodes = list('abcd')
        pairs = list(permutations(nodes, 2))
        for bits in range(1 << len(pairs)):
            arcs = {(a,b) for i,(a,b) in enumerate(pairs) if bits & (1 << i)}
            closure = set(arcs)
            for k in nodes:
                closure.update((i,j) for i in nodes for j in nodes if (i,k) in closure and (k,j) in closure)
            blocked = {j for i,j in closure if (i,i) in closure}
            edges = [{'from':a,'to':b,'kind':'dependency'} for a,b in arcs]
            order, cycles = conflicts.schedule(nodes, edges)
            self.assertEqual(set(nodes)-blocked, set(order))
            for a,b in arcs:
                if b not in blocked:
                    self.assertLess(order.index(a), order.index(b))
            self.assertEqual(bool(blocked), bool(cycles))
            self.assertEqual(blocked, {j for i,j in closure if i in {c[0] for c in cycles}})
            for cycle in cycles:
                self.assertEqual(cycle[0], cycle[-1])
                self.assertTrue(all(edge in arcs for edge in zip(cycle,cycle[1:])))


if __name__ == '__main__':
    unittest.main(verbosity=2)

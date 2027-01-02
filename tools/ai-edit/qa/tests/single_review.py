"""Value and journal checks for ordinary list entries requiring a single preview."""
from copy import deepcopy
import unittest

from simplecadapi.editor.ai_edit import batch_store, board
from simplecadapi.editor.ai_edit.contract import digest
from simplecadapi.editor.ai_edit.studio import Conflict


DEPTH = '孔深改成 8 毫米，直径不变，只改这个孔'
PLATE = '板厚改成 16 毫米，底面不变'
BORE = '直径改到 9 mm，孔深不变，只改这个孔'
HEAD = dict(versionId='V0', headGeneration=0, manifestDigest=digest('V0'))
KEY = digest('review-board')
REJECTED = (Conflict, ValueError)


def hit(slot):
    x = -16 + slot * 32
    common = dict(bindingId='review', occurrenceKey='plate', definitionBindingKey='def/plate',
                  topologyToken=f'edge_{slot}', kind='edge')
    pick = dict(**common, poseRevision=0, sceneGeneration=1, localPointMm=[x, 6, 14])
    target = dict(**common, definitionId='plate', wallToken=f'face_{slot}', blind=True,
                  entryMm=[x, 3, 14], bottomMm=[x, 3, 7], axis=[0, 0, -1],
                  diameterMm=6, depthMm=7)
    return pick, target


def entry(text, slot=0):
    pick, target = hit(slot)
    task, = board.change([], dict(op='add', pick=pick, text=text), target=target)
    task['head'] = deepcopy(HEAD)
    return task


def journal(*tasks):
    data = batch_store._empty()
    batch_store._record(data, deepcopy(list(tasks)), 'add')
    state = dict(boards={KEY: data})
    one = dict(board=KEY, revision=data['revision'], items=deepcopy(list(tasks)), queued=True)
    return state, one


class SingleEntries(unittest.TestCase):
    def test_depth_and_plate_not_scheduled_as_bore_growth(self):
        for text, op, key, value in ((DEPTH, 'setDepth', 'depthMm', 8),
                                     (PLATE, 'setThickness', 'thicknessMm', 16)):
            with self.subTest(op=op):
                task = entry(text)
                self.assertIsNone(task['intent'])
                self.assertEqual(op, task['single']['operation'])
                self.assertEqual(value, task['single'][key])
                self.assertEqual(text, task['single']['requestText'])
                self.assertEqual(6, task['target']['diameterMm'])
                self.assertEqual(7, task['target']['depthMm'])
                graph = board.analyse([task])
                self.assertFalse(graph['operations'])
                self.assertFalse(graph['included'])
                state, one = journal(task)
                before = deepcopy(state)
                batch_store.check_single(state, one)
                self.assertEqual(before, state)

    def test_explicit_revision_replaces_single_without_mutating_previous_entry(self):
        for text in (DEPTH, PLATE):
            with self.subTest(text=text):
                task = entry(text)
                before = deepcopy(task)
                updated = board.change([task], dict(op='message', id=task['id'], text=BORE))
                self.assertEqual(before, task)
                self.assertEqual(task['id'], updated[0]['id'])
                self.assertEqual(text, updated[0]['original'])
                self.assertIsNone(updated[0].get('single'))
                self.assertEqual('setDiameter', updated[0]['intent']['operation'])
                self.assertEqual(9, updated[0]['intent']['diameterMm'])
                self.assertEqual([task['id']], board.analyse(updated)['included'])

    def test_repick_or_unclear_message_retires_previous_specification(self):
        for text in (DEPTH, PLATE):
            task = entry(text)
            pick, target = hit(1)
            for action, new_target in ((dict(op='repick', pick=pick), target),
                                       (dict(op='message', text='请重新核对尺寸'), None)):
                with self.subTest(text=text, op=action['op']):
                    new, = board.change([task], dict(action, id=task['id']), target=new_target)
                    self.assertIsNone(new.get('single'))
                    self.assertIsNone(new['intent'])
                    self.assertEqual(task['revision'] + 1, new['revision'])
                    if new_target:
                        self.assertEqual(new_target, new['target'])
                    self.assertFalse(board.analyse([new])['operations'])


class SingleJournal(unittest.TestCase):
    def test_stale_revision_even_if_content_is_unchanged(self):
        state, one = journal(entry(DEPTH))
        data = state['boards'][KEY]
        batch_store._record(data, deepcopy(data['items']), 'move')
        with self.assertRaises(REJECTED):
            batch_store.check_single(state, one)
        batch_store.check_single(state, dict(one, revision=data['revision']))

    def test_reject_wrong_board_id_head_target_and_amount(self):
        state, one = journal(entry(DEPTH))
        original = deepcopy(state)
        with self.assertRaises(REJECTED):
            batch_store.check_single(state, dict(one, board=digest('other-board')))
        for keys, value in ((('id',), 'f' * 32), (('head', 'headGeneration'), 1),
                            (('target', 'wallToken'), 'face_1'), (('single', 'depthMm'), 10)):
            with self.subTest(keys=keys):
                altered = deepcopy(one)
                node = altered['items'][0]
                for key in keys[:-1]:
                    node = node[key]
                node[keys[-1]] = value
                with self.assertRaises(REJECTED):
                    batch_store.check_single(state, altered)
        self.assertEqual(original, state)

    def test_mixed_list_cannot_be_presented_as_a_single_entry(self):
        for first, second in ((DEPTH, BORE), (PLATE, BORE), (DEPTH, PLATE)):
            state, mixed = journal(entry(first), entry(second, 1))
            for claimed in (mixed['items'], mixed['items'][:1], mixed['items'][1:]):
                with self.subTest(first=first, second=second, count=len(claimed)):
                    with self.assertRaises(REJECTED):
                        batch_store.check_single(state, dict(mixed, items=claimed))

    def test_single_preview_does_not_accept_unresolved_or_batch_entries(self):
        for text in ('', BORE):
            with self.subTest(text=text):
                state, one = journal(entry(text))
                with self.assertRaises(REJECTED):
                    batch_store.check_single(state, one)

    def test_edited_persisted_value_must_still_match_journal_digest(self):
        state, one = journal(entry(PLATE))
        state['boards'][KEY]['items'][0]['single']['thicknessMm'] = 24
        one['items'][0]['single']['thicknessMm'] = 24
        with self.assertRaises(REJECTED):
            batch_store.check_single(state, one)


if __name__ == '__main__':
    unittest.main()
